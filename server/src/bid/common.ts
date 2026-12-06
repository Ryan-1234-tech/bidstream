import type pg from 'pg';
import { pool } from '../db.js';
import { redis, keys } from '../redis.js';
import type { LotView, RejectReason } from './types.js';

const ms = (d: Date | null) => (d ? d.getTime() : null);

export function rowToLot(r: any): LotView {
  return {
    id: r.id,
    auctionId: r.auction_id,
    lotOrder: r.lot_order,
    playerName: r.player_name,
    role: r.role ?? null,
    basePrice: r.base_price,
    currentPrice: r.current_price,
    leadingTeamId: r.leading_team_id ?? null,
    status: r.status,
    opensAt: ms(r.opens_at),
    endsAt: ms(r.ends_at),
    soldPrice: r.sold_price ?? null,
    version: r.version,
  };
}

export async function loadLot(lotId: number, q: pg.Pool | pg.PoolClient = pool): Promise<LotView | null> {
  const { rows } = await q.query('SELECT * FROM lots WHERE id = $1', [lotId]);
  return rows[0] ? rowToLot(rows[0]) : null;
}

/** Minimum acceptable next bid: base price if nobody has bid, else current + increment. */
export function minNextBid(currentPrice: number, leader: number | null, minIncrement: number) {
  return leader == null ? currentPrice : currentPrice + minIncrement;
}

/** Shared validation used to explain rejections (the database/Lua guard is authoritative). */
export function diagnose(s: {
  lotStatus: string;
  auctionStatus: string;
  opensAt: number | null;
  endsAt: number | null;
  now: number;
  leader: number | null;
  teamId: number | null;
  currentPrice: number;
  minIncrement: number;
  purse: number | null;
  amount: number;
}): { reason: RejectReason; minNext?: number } | null {
  if (s.teamId == null) return { reason: 'not_in_auction' };
  if (s.auctionStatus !== 'live') return { reason: 'auction_not_live' };
  if (s.lotStatus !== 'open' || s.endsAt == null || s.endsAt <= s.now) return { reason: 'lot_closed' };
  if (s.opensAt != null && s.opensAt > s.now) return { reason: 'not_open_yet' };
  if (s.leader === s.teamId) return { reason: 'already_leading' };
  const minNext = minNextBid(s.currentPrice, s.leader, s.minIncrement);
  if (s.amount < minNext) return { reason: 'too_low', minNext };
  if (s.purse == null || s.amount > s.purse) return { reason: 'insufficient_purse' };
  return null;
}

/** Diagnostic read (no locks) used after a guarded write affected 0 rows. */
export async function explainRejection(lotId: number, userId: number, amount: number) {
  const { rows } = await pool.query(
    `SELECT l.status, l.current_price, l.leading_team_id, l.opens_at, l.ends_at, l.auction_id,
            a.status AS auction_status, a.min_increment, t.id AS team_id, t.purse_remaining,
            (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now_ms
       FROM lots l
       JOIN auctions a ON a.id = l.auction_id
       LEFT JOIN teams t ON t.auction_id = l.auction_id AND t.owner_id = $2
      WHERE l.id = $1`,
    [lotId, userId],
  );
  const r = rows[0];
  if (!r) return { reason: 'not_found' as RejectReason };
  const d = diagnose({
    lotStatus: r.status,
    auctionStatus: r.auction_status,
    opensAt: ms(r.opens_at),
    endsAt: ms(r.ends_at),
    now: r.now_ms,
    leader: r.leading_team_id,
    teamId: r.team_id,
    currentPrice: r.current_price,
    minIncrement: r.min_increment,
    purse: r.purse_remaining,
    amount,
  });
  // Raced with another bid that has since committed: report as outbid.
  return { ...(d ?? { reason: 'too_low' as RejectReason }), auctionId: r.auction_id as number };
}

// ---- write-through lot cache (cache-aside reads, version-guarded writes) ----

const CACHE_SET = `
local v = tonumber(redis.call('HGET', KEYS[1], 'version') or '-1')
if tonumber(ARGV[1]) > v then
  redis.call('HSET', KEYS[1], 'version', ARGV[1], 'json', ARGV[2])
  redis.call('EXPIRE', KEYS[1], 86400)
  return 1
end
return 0
`;

/** Only ever moves the cache forward: concurrent writers can't overwrite a newer version. */
export async function cacheLot(lot: LotView) {
  await redis.eval(CACHE_SET, 1, keys.lot(lot.id), lot.version, JSON.stringify(lot)).catch(() => {});
}

export async function cachedLot(lotId: number): Promise<LotView | null> {
  const json = await redis.hget(keys.lot(lotId), 'json').catch(() => null);
  if (json) return JSON.parse(json);
  const lot = await loadLot(lotId);
  if (lot) await cacheLot(lot);
  return lot;
}

/** Previous leader = team of the bid that produced version-1 (versions are gap-free per lot). */
export async function previousLeader(c: pg.PoolClient, lotId: number, version: number): Promise<number | null> {
  if (version <= 1) return null;
  const { rows } = await c.query('SELECT team_id FROM bids WHERE lot_id = $1 AND lot_version = $2', [lotId, version - 1]);
  return rows[0]?.team_id ?? null;
}

export async function insertBidOutbox(
  c: pg.PoolClient,
  e: { auctionId: number; lotId: number; teamId: number; amount: number; version: number; prevTeamId: number | null; playerName: string; at: number },
) {
  await c.query(`INSERT INTO outbox (topic, partition_key, payload) VALUES ('bid-events', $1, $2)`, [
    String(e.lotId),
    JSON.stringify({ type: 'bid', ...e }),
  ]);
}

export async function findDuplicate(idempotencyKey: string) {
  const { rows } = await pool.query(
    `SELECT b.lot_id, b.team_id, b.amount, b.lot_version, b.created_at, l.auction_id, t.owner_id
       FROM bids b JOIN lots l ON l.id = b.lot_id JOIN teams t ON t.id = b.team_id
      WHERE b.idempotency_key = $1`,
    [idempotencyKey],
  );
  return rows[0] ?? null;
}
