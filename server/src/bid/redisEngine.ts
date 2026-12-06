import { pool, tx } from '../db.js';
import { blocking, keys, redis } from '../redis.js';
import { loadLot, insertBidOutbox, rowToLot } from './common.js';
import type { BidEngine, BidInput, BidResult, LotView } from './types.js';
import type { Redis } from 'ioredis';

/**
 * Strategy 3: Redis Lua script as the bid arbiter.
 * Redis runs one script at a time, so validate-and-update is atomic with no row locks.
 * Accepted bids are appended to a stream in the same script and persisted to Postgres
 * asynchronously by the persister. Trade-off: if Redis loses data before the persister
 * catches up, those acknowledged bids are lost (use AOF appendfsync everysec/always to bound it).
 */

const PLACE = `
local lotKey, purseKey, idemKey, streamKey = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local team, amountS, idem, lotId, maxlen = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5]
if redis.call('EXISTS', lotKey) == 0 then return {'no_state'} end
local dup = redis.call('GET', idemKey)
if dup then return {'duplicate', dup} end
local l = redis.call('HMGET', lotKey, 'status', 'price', 'leader', 'ends', 'opens', 'inc', 'ext', 'version')
local price, ends, opens = tonumber(l[2]), tonumber(l[4]), tonumber(l[5])
local inc, ext, ver = tonumber(l[6]), tonumber(l[7]), tonumber(l[8])
local leader = l[3] or ''
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
if l[1] ~= 'open' or now >= ends then return {'lot_closed'} end
if now < opens then return {'not_open_yet'} end
if leader == team then return {'already_leading'} end
local amount = tonumber(amountS)
local minNext = price
if leader ~= '' then minNext = price + inc end
if amount < minNext then return {'too_low', string.format('%.0f', minNext)} end
local purse = redis.call('HGET', purseKey, team)
if not purse then return {'no_purse'} end
if amount > tonumber(purse) then return {'insufficient_purse'} end
ver = ver + 1
local newEnds = math.max(ends, now + ext * 1000)
local endsS = string.format('%.0f', newEnds)
local nowS = string.format('%.0f', now)
redis.call('HSET', lotKey, 'price', amountS, 'leader', team, 'ends', endsS, 'version', ver)
redis.call('SET', idemKey, ver .. ':' .. team .. ':' .. amountS .. ':' .. nowS, 'EX', 86400)
redis.call('XADD', streamKey, 'MAXLEN', '~', maxlen, '*',
  'lot', lotId, 'team', team, 'amount', amountS, 'version', ver, 'idem', idem, 'ts', nowS, 'prev', leader)
return {'ok', tostring(ver), endsS, leader, nowS}
`;

const FINALIZE = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {'none'} end
local l = redis.call('HMGET', KEYS[1], 'status', 'price', 'leader', 'ends', 'version')
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
if l[1] == 'open' and tonumber(l[4]) > now then return {'extended', l[4]} end
redis.call('HSET', KEYS[1], 'status', 'closed')
redis.call('PEXPIRE', KEYS[1], 600000)
return {'final', l[2], l[3] or '', l[5]}
`;

const STREAM_MAXLEN = process.env.PERSIST_STREAM_MAXLEN ?? '200000';
const GROUP = 'persister';

type Static = { lot: LotView; minIncrement: number; extSecs: number };

export class RedisEngine implements BidEngine {
  name = 'redis';
  private statics = new Map<number, Static>();
  private teams = new Map<string, number>(); // `${auctionId}:${userId}` -> teamId
  private running = false;
  private conn: Redis | null = null;
  private loopDone: Promise<void> | null = null;

  private async staticInfo(lotId: number): Promise<Static | null> {
    const hit = this.statics.get(lotId);
    if (hit) return hit;
    const { rows } = await pool.query(
      `SELECT l.*, a.min_increment, a.bid_extension_secs FROM lots l JOIN auctions a ON a.id = l.auction_id WHERE l.id = $1`,
      [lotId],
    );
    if (!rows[0]) return null;
    const s = { lot: rowToLot(rows[0]), minIncrement: rows[0].min_increment, extSecs: rows[0].bid_extension_secs };
    this.statics.set(lotId, s);
    return s;
  }

  private async teamFor(auctionId: number, userId: number): Promise<number | null> {
    const k = `${auctionId}:${userId}`;
    if (this.teams.has(k)) return this.teams.get(k)!;
    const { rows } = await pool.query('SELECT id FROM teams WHERE auction_id = $1 AND owner_id = $2', [auctionId, userId]);
    if (!rows[0]) return null;
    this.teams.set(k, rows[0].id);
    return rows[0].id;
  }

  /** (Re)build arbiter state for a lot from Postgres (cold start, Redis restart, lot opened). */
  async prime(lotId: number) {
    const s = await this.staticInfo(lotId);
    const lot = await loadLot(lotId);
    if (!s || !lot || lot.status !== 'open') return false;
    const { rows: teams } = await pool.query('SELECT id, purse_remaining FROM teams WHERE auction_id = $1', [lot.auctionId]);
    const m = redis.multi();
    // HSETNX semantics for the whole hash: only create if absent, never roll back a newer state.
    m.eval(
      `if redis.call('EXISTS', KEYS[1]) == 0 then redis.call('HSET', KEYS[1], unpack(ARGV)) end return 1`,
      1,
      keys.arbLot(lotId),
      'status', 'open', 'price', lot.currentPrice, 'leader', lot.leadingTeamId ?? '',
      'ends', lot.endsAt!, 'opens', lot.opensAt ?? 0, 'inc', s.minIncrement, 'ext', s.extSecs,
      'version', lot.version, 'auction', lot.auctionId,
    );
    if (teams.length) m.hset(keys.arbPurse(lot.auctionId), Object.fromEntries(teams.map((t) => [t.id, t.purse_remaining])));
    await m.exec();
    return true;
  }

  async place({ lotId, userId, amount, idempotencyKey }: BidInput): Promise<BidResult> {
    const s = await this.staticInfo(lotId);
    if (!s) return { ok: false, reason: 'not_found' };
    const auctionId = s.lot.auctionId;
    const teamId = await this.teamFor(auctionId, userId);
    if (teamId == null) return { ok: false, reason: 'not_in_auction', auctionId };

    for (let attempt = 0; attempt < 2; attempt++) {
      const r = (await redis.eval(
        PLACE,
        4,
        keys.arbLot(lotId),
        keys.arbPurse(auctionId),
        keys.arbIdem(idempotencyKey),
        keys.persistStream,
        String(teamId),
        String(amount),
        idempotencyKey,
        String(lotId),
        STREAM_MAXLEN,
      )) as string[];
      switch (r[0]) {
        case 'ok': {
          const version = Number(r[1]);
          const prev = r[3] ? Number(r[3]) : null;
          const at = Number(r[4]);
          const lot: LotView = { ...s.lot, currentPrice: amount, leadingTeamId: teamId, endsAt: Number(r[2]), version, status: 'open' };
          return { ok: true, duplicate: false, auctionId, lot, prevLeaderTeamId: prev, bid: { lotId, teamId, amount, version, at, idempotencyKey } };
        }
        case 'duplicate': {
          const [ver, team, amt, ts] = r[1].split(':').map(Number);
          if (team !== teamId) return { ok: false, reason: 'invalid', auctionId };
          const lot = (await this.liveLot(lotId))!;
          return { ok: true, duplicate: true, auctionId, lot, prevLeaderTeamId: null, bid: { lotId, teamId, amount: amt, version: ver, at: ts, idempotencyKey } };
        }
        case 'no_state':
        case 'no_purse':
          if (!(await this.prime(lotId))) return { ok: false, reason: 'lot_closed', auctionId };
          if (r[0] === 'no_purse') {
            const { rows } = await pool.query('SELECT id, purse_remaining FROM teams WHERE auction_id = $1', [auctionId]);
            if (rows.length) await redis.hset(keys.arbPurse(auctionId), Object.fromEntries(rows.map((t) => [t.id, t.purse_remaining])));
          }
          continue;
        case 'too_low':
          return { ok: false, reason: 'too_low', minNext: Number(r[1]), auctionId };
        default:
          return { ok: false, reason: r[0] as any, auctionId };
      }
    }
    return { ok: false, reason: 'lot_closed', auctionId };
  }

  async liveLot(lotId: number): Promise<LotView | null> {
    const h = await redis.hgetall(keys.arbLot(lotId));
    const s = await this.staticInfo(lotId);
    if (!s) return null;
    if (!h.status || h.status !== 'open') return loadLot(lotId);
    return {
      ...s.lot,
      status: 'open',
      currentPrice: Number(h.price),
      leadingTeamId: h.leader ? Number(h.leader) : null,
      endsAt: Number(h.ends),
      opensAt: Number(h.opens) || s.lot.opensAt,
      version: Number(h.version),
    };
  }

  async onLotOpened(lot: LotView) {
    this.statics.delete(lot.id);
    await this.prime(lot.id);
  }

  async onLotClosed(lot: LotView, purses: Record<number, number>) {
    this.statics.delete(lot.id);
    if (Object.keys(purses).length) await redis.hset(keys.arbPurse(lot.auctionId), purses);
  }

  async finalize(lotId: number) {
    const r = (await redis.eval(FINALIZE, 1, keys.arbLot(lotId))) as string[];
    if (r[0] === 'none') return null;
    if (r[0] === 'extended') return { kind: 'extended' as const, endsAt: Number(r[1]) };
    return { kind: 'final' as const, price: Number(r[1]), leader: r[2] ? Number(r[2]) : null, version: Number(r[3]) };
  }

  // ---------------- async persister: bids-persist stream -> Postgres ----------------

  start() {
    if (this.running) return;
    this.running = true;
    this.conn = blocking('persister');
    this.loopDone = this.loop();
  }

  async stop() {
    this.running = false;
    this.conn?.disconnect();
    await this.loopDone?.catch(() => {});
  }

  private async loop() {
    const conn = this.conn!;
    await conn.xgroup('CREATE', keys.persistStream, GROUP, '0', 'MKSTREAM').catch(() => {});
    const consumer = `p-${process.pid}`;
    let cursor = '0'; // first drain our own pending entries (crash recovery), then new ones
    while (this.running) {
      try {
        const res = (await conn.xreadgroup('GROUP', GROUP, consumer, 'COUNT', 200, 'BLOCK', 1000, 'STREAMS', keys.persistStream, cursor)) as
          | [string, [string, string[]][]][]
          | null;
        const entries = res?.[0]?.[1] ?? [];
        if (cursor === '0' && entries.length === 0) {
          cursor = '>';
          continue;
        }
        if (entries.length === 0) continue;
        await this.persist(entries);
        await conn.xack(keys.persistStream, GROUP, ...entries.map((e) => e[0]));
      } catch (e) {
        if (!this.running) break;
        console.error('[persister]', (e as Error).message);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  private async persist(entries: [string, string[]][]) {
    await tx(async (c) => {
      for (const [, flat] of entries) {
        const f: Record<string, string> = {};
        for (let i = 0; i < flat.length; i += 2) f[flat[i]] = flat[i + 1];
        const lotId = Number(f.lot);
        const s = await this.staticInfo(lotId);
        if (!s) continue;
        const version = Number(f.version);
        const amount = Number(f.amount);
        const teamId = Number(f.team);
        const at = Number(f.ts);
        await c.query('SAVEPOINT p');
        try {
          const ins = await c.query(
            `INSERT INTO bids (lot_id, team_id, amount, lot_version, idempotency_key, created_at)
             VALUES ($1,$2,$3,$4,$5, to_timestamp($6 / 1000.0)) ON CONFLICT DO NOTHING RETURNING id`,
            [lotId, teamId, amount, version, f.idem, at],
          );
          await c.query(
            `UPDATE lots SET current_price = $2, leading_team_id = $3, version = $4,
                    ends_at = GREATEST(ends_at, to_timestamp($5 / 1000.0) + make_interval(secs => $6::int))
              WHERE id = $1 AND version < $4 AND status = 'open'`,
            [lotId, amount, teamId, version, at, s.extSecs],
          );
          if (ins.rowCount) {
            await insertBidOutbox(c, {
              auctionId: s.lot.auctionId,
              lotId,
              teamId,
              amount,
              version,
              prevTeamId: f.prev ? Number(f.prev) : null,
              playerName: s.lot.playerName,
              at,
            });
          }
          await c.query('RELEASE SAVEPOINT p');
        } catch (e) {
          await c.query('ROLLBACK TO SAVEPOINT p');
          console.error('[persister] dropping entry', f, (e as Error).message);
        }
      }
    });
  }
}
