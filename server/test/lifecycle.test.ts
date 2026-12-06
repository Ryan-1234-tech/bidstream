import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, pool } from '../src/db.js';
import { closeRedis, redis, keys } from '../src/redis.js';
import { engine } from '../src/bid/index.js';
import { closeOneDueLot } from '../src/lots.js';
import { relayOutboxOnce } from '../src/workers/index.js';
import { allowBid } from '../src/lib/ratelimit.js';
import { resetDb, seedAuction, uuid } from './helpers.js';

afterAll(async () => {
  await closeRedis();
  await closeDb();
});

describe('lot lifecycle (default engine)', () => {
  beforeEach(resetDb);

  it('closing sells to the leader, deducts the purse in the same tx, and opens the next lot', async () => {
    const { users, teams, lots } = await seedAuction({ teams: 2, purse: 100_000 });
    const r = await engine.place({ lotId: lots[0], userId: users[1], amount: 40_000, idempotencyKey: uuid() });
    expect(r.ok).toBe(true);
    await pool.query(`UPDATE lots SET ends_at = now() - interval '1 ms' WHERE id = $1`, [lots[0]]);
    expect(await closeOneDueLot()).toBe(true);

    const lot = (await pool.query('SELECT * FROM lots WHERE id = $1', [lots[0]])).rows[0];
    expect(lot).toMatchObject({ status: 'sold', sold_price: 40_000, leading_team_id: teams[1] });
    const purse = (await pool.query('SELECT purse_remaining FROM teams WHERE id = $1', [teams[1]])).rows[0].purse_remaining;
    expect(purse).toBe(60_000);
    const next = (await pool.query('SELECT status FROM lots WHERE id = $1', [lots[1]])).rows[0];
    expect(next.status).toBe('open');

    // Late bid on the sold lot is rejected.
    const late = await engine.place({ lotId: lots[0], userId: users[0], amount: 90_000, idempotencyKey: uuid() });
    expect(late).toMatchObject({ ok: false, reason: 'lot_closed' });
  });

  it('no bids => unsold; last lot closing ends the auction', async () => {
    const { auctionId, lots } = await seedAuction({ teams: 2, purse: 100_000, players: 1 });
    await pool.query(`UPDATE lots SET ends_at = now() - interval '1 ms' WHERE id = $1`, [lots[0]]);
    await closeOneDueLot();
    expect((await pool.query('SELECT status FROM lots WHERE id = $1', [lots[0]])).rows[0].status).toBe('unsold');
    expect((await pool.query('SELECT status FROM auctions WHERE id = $1', [auctionId])).rows[0].status).toBe('ended');
  });

  it('concurrent closers never double-sell (SKIP LOCKED)', async () => {
    const { users, teams, lots } = await seedAuction({ teams: 2, purse: 100_000 });
    await engine.place({ lotId: lots[0], userId: users[0], amount: 30_000, idempotencyKey: uuid() });
    await pool.query(`UPDATE lots SET ends_at = now() - interval '1 ms' WHERE id = $1`, [lots[0]]);
    await Promise.all(Array.from({ length: 6 }, () => closeOneDueLot()));
    const purse = (await pool.query('SELECT purse_remaining FROM teams WHERE id = $1', [teams[0]])).rows[0].purse_remaining;
    expect(purse).toBe(70_000); // deducted exactly once
  });

  it('outbox: every accepted bid produces exactly one event on the stream', async () => {
    const { users, lots } = await seedAuction({ teams: 2, purse: 1_000_000 });
    for (let i = 0; i < 5; i++) await engine.place({ lotId: lots[0], userId: users[i % 2], amount: 2000 + i * 1000, idempotencyKey: uuid() });
    while ((await relayOutboxOnce()) > 0);
    const entries = await redis.xrange(keys.stream, '-', '+');
    const bidEvents = entries.map(([, f]) => JSON.parse(f[f.indexOf('payload') + 1])).filter((p) => p.type === 'bid');
    expect(bidEvents.length).toBe(5);
    expect(bidEvents[1].prevTeamId).toBe(bidEvents[0].teamId);
    const unpublished = (await pool.query('SELECT count(*)::int AS c FROM outbox WHERE NOT published')).rows[0].c;
    expect(unpublished).toBe(0);
  });

  it('rate limiter allows a burst of 5 then throttles', async () => {
    const results = [];
    for (let i = 0; i < 8; i++) results.push(await allowBid(424242));
    expect(results.filter(Boolean).length).toBe(5);
  });
});
