import { tx } from '../db.js';
import {
  cachedLot,
  cacheLot,
  explainRejection,
  findDuplicate,
  insertBidOutbox,
  previousLeader,
  rowToLot,
} from './common.js';
import type { BidEngine, BidInput, BidResult } from './types.js';

/**
 * Strategy 1 (default): a single conditional UPDATE inside one transaction.
 * The WHERE clause *is* the validation, so two simultaneous bids can't both succeed:
 * the second waits on the row lock, then re-evaluates the WHERE against the new price.
 */
const GUARDED_UPDATE = `
UPDATE lots l
   SET current_price   = $3,
       leading_team_id = t.id,
       version         = l.version + 1,
       ends_at         = GREATEST(l.ends_at, now() + make_interval(secs => a.bid_extension_secs))
  FROM auctions a, teams t
 WHERE l.id = $1
   AND a.id = l.auction_id AND a.status = 'live'
   AND t.auction_id = l.auction_id AND t.owner_id = $2
   AND l.status = 'open'
   AND l.opens_at <= now()
   AND l.ends_at > now()
   AND l.leading_team_id IS DISTINCT FROM t.id
   AND ( (l.leading_team_id IS NULL AND $3 >= l.current_price)
         OR $3 >= l.current_price + a.min_increment )
   AND $3 <= t.purse_remaining
RETURNING l.*, t.id AS bidder_team_id`;

export class PgEngine implements BidEngine {
  name = 'postgres';

  async place({ lotId, userId, amount, idempotencyKey }: BidInput): Promise<BidResult> {
    const dup = await duplicateResult(idempotencyKey, userId);
    if (dup) return dup;

    const res = await tx(async (c) => {
      const { rows } = await c.query(GUARDED_UPDATE, [lotId, userId, amount]);
      if (rows.length === 0) return null; // rejected; ROLLBACK is a no-op
      const row = rows[0];
      const lot = rowToLot(row);
      const ins = await c.query(
        `INSERT INTO bids (lot_id, team_id, amount, lot_version, idempotency_key)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING created_at`,
        [lotId, row.bidder_team_id, amount, lot.version, idempotencyKey],
      );
      if (ins.rowCount === 0) throw new DuplicateRace();
      const prev = await previousLeader(c, lotId, lot.version);
      const at = (ins.rows[0].created_at as Date).getTime();
      await insertBidOutbox(c, {
        auctionId: lot.auctionId,
        lotId,
        teamId: row.bidder_team_id,
        amount,
        version: lot.version,
        prevTeamId: prev,
        playerName: lot.playerName,
        at,
      });
      return { lot, teamId: row.bidder_team_id as number, prev, at };
    }).catch(async (e) => {
      if (e instanceof DuplicateRace) return 'dup' as const;
      throw e;
    });

    if (res === 'dup') return (await duplicateResult(idempotencyKey, userId)) ?? { ok: false, reason: 'invalid' };
    if (!res) {
      // A concurrent retry with the same key may have won while we waited on the row lock.
      const d = await duplicateResult(idempotencyKey, userId);
      if (d) return d;
      return { ok: false, ...(await explainRejection(lotId, userId, amount)) };
    }
    return {
      ok: true,
      duplicate: false,
      auctionId: res.lot.auctionId,
      lot: res.lot,
      prevLeaderTeamId: res.prev,
      bid: { lotId, teamId: res.teamId, amount, version: res.lot.version, at: res.at, idempotencyKey },
    };
  }

  liveLot(lotId: number) {
    return cachedLot(lotId);
  }
  async onLotOpened(lot: import('./types.js').LotView) {
    await cacheLot(lot);
  }
  async onLotClosed(lot: import('./types.js').LotView) {
    await cacheLot(lot);
  }
}

export class DuplicateRace extends Error {}

/** A retried request with a known idempotency key returns the original outcome. */
export async function duplicateResult(idempotencyKey: string, userId: number): Promise<BidResult | null> {
  const d = await findDuplicate(idempotencyKey);
  if (!d) return null;
  if (d.owner_id !== userId) return { ok: false, reason: 'invalid' }; // key reuse by someone else
  const lot = await cachedLot(d.lot_id);
  return {
    ok: true,
    duplicate: true,
    auctionId: d.auction_id,
    lot: lot!,
    prevLeaderTeamId: null,
    bid: {
      lotId: d.lot_id,
      teamId: d.team_id,
      amount: d.amount,
      version: d.lot_version,
      at: (d.created_at as Date).getTime(),
      idempotencyKey,
    },
  };
}
