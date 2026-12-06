import type pg from 'pg';
import { config } from './config.js';
import { pool, tx } from './db.js';
import { engine } from './bid/index.js';
import { rowToLot } from './bid/common.js';
import type { LotView } from './bid/types.js';
import { publish } from './lib/events.js';
import { metrics } from './lib/metrics.js';
import { online } from './lib/presence.js';
import { badRequest, notFound } from './lib/errors.js';

async function outbox(c: pg.PoolClient, partitionKey: string, payload: Record<string, unknown>) {
  await c.query(`INSERT INTO outbox (topic, partition_key, payload) VALUES ('bid-events', $1, $2)`, [partitionKey, JSON.stringify(payload)]);
}

/** Puts the next pending player on the block, or ends the auction. Runs inside the caller's transaction. */
export async function openNextLot(c: pg.PoolClient, auctionId: number): Promise<LotView | null> {
  const { rows } = await c.query(
    `UPDATE lots SET status = 'open',
            opens_at = now() + make_interval(secs => $2::int),
            ends_at  = now() + make_interval(secs => $2::int + a.lot_duration_secs),
            current_price = base_price, leading_team_id = NULL, version = version + 1
       FROM auctions a
      WHERE lots.id = (SELECT id FROM lots WHERE auction_id = $1 AND status = 'pending' ORDER BY lot_order LIMIT 1 FOR UPDATE)
        AND a.id = lots.auction_id
      RETURNING lots.*`,
    [auctionId, config.lotGapSecs],
  );
  if (!rows[0]) {
    await c.query(`UPDATE auctions SET status = 'ended' WHERE id = $1`, [auctionId]);
    await outbox(c, `auction:${auctionId}`, { type: 'auction_ended', auctionId });
    return null;
  }
  const lot = rowToLot(rows[0]);
  await outbox(c, String(lot.id), { type: 'lot_opened', auctionId, lotId: lot.id, playerName: lot.playerName, basePrice: lot.basePrice });
  return lot;
}

async function announceOpened(auctionId: number, next: LotView | null) {
  if (next) {
    await engine.onLotOpened(next);
    await publish(auctionId, { type: 'lot_opened', lot: next });
  } else {
    await publish(auctionId, { type: 'auction_ended' });
  }
}

export async function startAuction(auctionId: number, userId: number) {
  const next = await tx(async (c) => {
    const a = await c.query(`SELECT created_by, status FROM auctions WHERE id = $1 FOR UPDATE`, [auctionId]);
    if (!a.rows[0]) throw notFound();
    if (a.rows[0].created_by !== userId) throw badRequest('only_creator_can_start');
    if (a.rows[0].status !== 'scheduled') throw badRequest('already_started');
    const t = await c.query(`SELECT count(*)::int AS n FROM teams WHERE auction_id = $1`, [auctionId]);
    if (t.rows[0].n < 1) throw badRequest('need_at_least_one_team');
    await c.query(`UPDATE auctions SET status = 'live', starts_at = now() WHERE id = $1`, [auctionId]);
    await outbox(c, `auction:${auctionId}`, { type: 'auction_started', auctionId });
    return openNextLot(c, auctionId);
  });
  await publish(auctionId, { type: 'auction_started' });
  await announceOpened(auctionId, next);
}

/**
 * Closes one expired lot (sold/unsold), deducts the winner's purse in the same transaction,
 * and opens the next lot. SKIP LOCKED lets several workers run safely side by side.
 * Returns false when nothing was due.
 */
export async function closeOneDueLot(): Promise<boolean> {
  let after: (() => Promise<void>) | null = null;
  const did = await tx(async (c) => {
    const { rows } = await c.query(
      `SELECT * FROM lots WHERE status = 'open' AND ends_at <= now()
        ORDER BY ends_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
    );
    if (!rows[0]) return false;
    let lot = rowToLot(rows[0]);

    // Redis-arbiter mode: the arbiter's state is authoritative for price/leader/timer.
    if (engine.finalize) {
      const f = await engine.finalize(lot.id);
      if (f?.kind === 'extended') {
        await c.query(`UPDATE lots SET ends_at = GREATEST(ends_at, to_timestamp($2 / 1000.0)) WHERE id = $1`, [lot.id, f.endsAt]);
        return true;
      }
      if (f) lot = { ...lot, currentPrice: f.leader ? f.price : lot.currentPrice, leadingTeamId: f.leader, version: Math.max(lot.version, f.version) };
    }

    const purses: Record<number, number> = {};
    let outcome: 'sold' | 'unsold' = lot.leadingTeamId ? 'sold' : 'unsold';
    if (outcome === 'sold') {
      await c.query('SAVEPOINT pay');
      try {
        const p = await c.query(`UPDATE teams SET purse_remaining = purse_remaining - $2 WHERE id = $1 RETURNING purse_remaining`, [
          lot.leadingTeamId,
          lot.currentPrice,
        ]);
        purses[lot.leadingTeamId!] = p.rows[0].purse_remaining;
        await c.query('RELEASE SAVEPOINT pay');
      } catch (e) {
        // CHECK (purse_remaining >= 0) fired. Can't happen if bid validation held; fail safe to unsold.
        await c.query('ROLLBACK TO SAVEPOINT pay');
        console.error(`[closer] purse check failed for lot ${lot.id}, marking unsold`, (e as Error).message);
        outcome = 'unsold';
      }
    }
    const upd = await c.query(
      `UPDATE lots SET status = $2, sold_price = $3, current_price = $4, leading_team_id = $5,
              version = $6 + 1, closed_at = now()
        WHERE id = $1 RETURNING *`,
      [lot.id, outcome, outcome === 'sold' ? lot.currentPrice : null, lot.currentPrice, outcome === 'sold' ? lot.leadingTeamId : null, lot.version],
    );
    const closed = rowToLot(upd.rows[0]);
    await outbox(c, String(lot.id), {
      type: outcome === 'sold' ? 'lot_sold' : 'lot_unsold',
      auctionId: lot.auctionId,
      lotId: lot.id,
      playerName: lot.playerName,
      teamId: closed.leadingTeamId,
      price: closed.soldPrice,
    });
    const next = await openNextLot(c, lot.auctionId);
    metrics.lotsClosed.inc({ outcome });

    after = async () => {
      await engine.onLotClosed(closed, purses);
      await publish(lot.auctionId, { type: 'lot_closed', lot: closed, purses });
      await announceOpened(lot.auctionId, next);
    };
    return true;
  });
  if (after) await (after as () => Promise<void>)();
  return did;
}

/** Everything a (re)connecting client needs to render the room immediately. */
export async function auctionSnapshot(auctionId: number, userId?: number) {
  const a = await pool.query(
    `SELECT a.*, u.name AS creator_name FROM auctions a JOIN users u ON u.id = a.created_by WHERE a.id = $1`,
    [auctionId],
  );
  if (!a.rows[0]) return null;
  const [teams, lots, recent, onlineIds] = await Promise.all([
    pool.query(
      `SELECT t.id, t.name, t.owner_id, u.name AS owner_name, t.purse_remaining
         FROM teams t JOIN users u ON u.id = t.owner_id WHERE t.auction_id = $1 ORDER BY t.id`,
      [auctionId],
    ),
    pool.query(`SELECT * FROM lots WHERE auction_id = $1 ORDER BY lot_order`, [auctionId]),
    pool.query(
      `SELECT b.lot_id, b.team_id, b.amount, b.lot_version, b.created_at, b.idempotency_key
         FROM bids b JOIN lots l ON l.id = b.lot_id
        WHERE l.auction_id = $1 ORDER BY b.id DESC LIMIT 50`,
      [auctionId],
    ),
    online(auctionId).catch(() => [] as number[]),
  ]);
  const lotViews = lots.rows.map(rowToLot);
  const openIdx = lotViews.findIndex((l) => l.status === 'open');
  if (openIdx >= 0) {
    const live = await engine.liveLot(lotViews[openIdx].id);
    if (live && live.version >= lotViews[openIdx].version) lotViews[openIdx] = live;
  }
  const onlineUsers = onlineIds.length
    ? (await pool.query(`SELECT id, name FROM users WHERE id = ANY($1::bigint[])`, [onlineIds])).rows
    : [];
  const ar = a.rows[0];
  return {
    serverTime: Date.now(),
    auction: {
      id: ar.id,
      title: ar.title,
      status: ar.status,
      minIncrement: ar.min_increment,
      purse: ar.purse,
      lotDurationSecs: ar.lot_duration_secs,
      bidExtensionSecs: ar.bid_extension_secs,
      maxTeams: ar.max_teams,
      createdBy: ar.created_by,
      creatorName: ar.creator_name,
      startsAt: ar.starts_at?.getTime() ?? null,
    },
    teams: teams.rows.map((t) => ({ id: t.id, name: t.name, ownerId: t.owner_id, ownerName: t.owner_name, purseRemaining: t.purse_remaining })),
    lots: lotViews,
    recentBids: recent.rows.map((b) => ({
      lotId: b.lot_id,
      teamId: b.team_id,
      amount: b.amount,
      version: b.lot_version,
      at: (b.created_at as Date).getTime(),
      idempotencyKey: b.idempotency_key,
    })),
    online: onlineUsers.map((u) => ({ id: u.id, name: u.name })),
    myTeamId: userId ? (teams.rows.find((t) => t.owner_id === userId)?.id ?? null) : null,
    engine: engine.name,
  };
}
