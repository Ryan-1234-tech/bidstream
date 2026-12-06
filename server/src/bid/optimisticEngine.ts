import { pool, tx } from '../db.js';
import { metrics } from '../lib/metrics.js';
import { cachedLot, cacheLot, diagnose, insertBidOutbox, previousLeader, rowToLot } from './common.js';
import { DuplicateRace, duplicateResult } from './pgEngine.js';
import type { BidEngine, BidInput, BidResult, LotView } from './types.js';
import client from 'prom-client';
import { registry } from '../lib/metrics.js';

const retries = new client.Counter({
  name: 'bidstream_optimistic_retries_total',
  help: 'Version conflicts retried by the optimistic engine',
  registers: [registry],
});

const MAX_ATTEMPTS = parseInt(process.env.OPTIMISTIC_MAX_ATTEMPTS ?? '5', 10);

/**
 * Strategy 2: optimistic concurrency. Read without locks, validate in the app,
 * then UPDATE ... WHERE version = $seen. If someone else won the race, retry.
 * Cheap under low contention; collapses under a hot lot (most attempts conflict).
 */
export class OptimisticEngine implements BidEngine {
  name = 'optimistic';

  async place({ lotId, userId, amount, idempotencyKey }: BidInput): Promise<BidResult> {
    const dup = await duplicateResult(idempotencyKey, userId);
    if (dup) return dup;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const { rows } = await pool.query(
        `SELECT l.*, a.status AS auction_status, a.min_increment, a.bid_extension_secs,
                t.id AS team_id, t.purse_remaining,
                (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now_ms
           FROM lots l JOIN auctions a ON a.id = l.auction_id
           LEFT JOIN teams t ON t.auction_id = l.auction_id AND t.owner_id = $2
          WHERE l.id = $1`,
        [lotId, userId],
      );
      const r = rows[0];
      if (!r) return { ok: false, reason: 'not_found' };
      const seen = rowToLot(r);
      const bad = diagnose({
        lotStatus: seen.status,
        auctionStatus: r.auction_status,
        opensAt: seen.opensAt,
        endsAt: seen.endsAt,
        now: r.now_ms,
        leader: seen.leadingTeamId,
        teamId: r.team_id,
        currentPrice: seen.currentPrice,
        minIncrement: r.min_increment,
        purse: r.purse_remaining,
        amount,
      });
      if (bad) {
        // A concurrent request with the same idempotency key may already have committed.
        const d = await duplicateResult(idempotencyKey, userId);
        if (d) return d;
        return { ok: false, ...bad, auctionId: seen.auctionId };
      }

      const res = await tx(async (c) => {
        const upd = await c.query(
          `UPDATE lots SET current_price = $3, leading_team_id = $4, version = version + 1,
                  ends_at = GREATEST(ends_at, now() + make_interval(secs => $5::int))
            WHERE id = $1 AND version = $2 AND status = 'open' AND ends_at > now()
            RETURNING *`,
          [lotId, seen.version, amount, r.team_id, r.bid_extension_secs],
        );
        if (upd.rowCount === 0) return null; // lost the race
        const lot: LotView = rowToLot(upd.rows[0]);
        const ins = await c.query(
          `INSERT INTO bids (lot_id, team_id, amount, lot_version, idempotency_key)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (idempotency_key) DO NOTHING RETURNING created_at`,
          [lotId, r.team_id, amount, lot.version, idempotencyKey],
        );
        if (ins.rowCount === 0) throw new DuplicateRace();
        const prev = await previousLeader(c, lotId, lot.version);
        const at = (ins.rows[0].created_at as Date).getTime();
        await insertBidOutbox(c, { auctionId: lot.auctionId, lotId, teamId: r.team_id, amount, version: lot.version, prevTeamId: prev, playerName: lot.playerName, at });
        return { lot, prev, at };
      }).catch((e) => {
        if (e instanceof DuplicateRace) return 'dup' as const;
        throw e;
      });

      if (res === 'dup') return (await duplicateResult(idempotencyKey, userId)) ?? { ok: false, reason: 'invalid' };
      if (res) {
        return {
          ok: true,
          duplicate: false,
          auctionId: res.lot.auctionId,
          lot: res.lot,
          prevLeaderTeamId: res.prev,
          bid: { lotId, teamId: r.team_id, amount, version: res.lot.version, at: res.at, idempotencyKey },
        };
      }
      const d = await duplicateResult(idempotencyKey, userId);
      if (d) return d;
      retries.inc();
      metrics.bids.inc({ result: 'retry', engine: this.name });
    }
    return { ok: false, reason: 'contention' };
  }

  liveLot(lotId: number) {
    return cachedLot(lotId);
  }
  async onLotOpened(lot: LotView) {
    await cacheLot(lot);
  }
  async onLotClosed(lot: LotView) {
    await cacheLot(lot);
  }
}
