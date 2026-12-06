import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, pool } from '../src/db.js';
import { closeRedis } from '../src/redis.js';
import { PgEngine } from '../src/bid/pgEngine.js';
import { OptimisticEngine } from '../src/bid/optimisticEngine.js';
import { RedisEngine } from '../src/bid/redisEngine.js';
import type { BidEngine } from '../src/bid/types.js';
import { resetDb, seedAuction, sleep, uuid } from './helpers.js';

const engines: [string, () => BidEngine][] = [
  ['postgres (conditional UPDATE)', () => new PgEngine()],
  ['optimistic (version + retry)', () => new OptimisticEngine()],
  ['redis (Lua arbiter + async persist)', () => new RedisEngine()],
];

afterAll(async () => {
  await closeRedis();
  await closeDb();
});

/** Waits until the redis engine's persister has written `n` bids for the lot. */
async function settle(engine: BidEngine, lotId: number, n: number) {
  if (engine.name !== 'redis') return;
  for (let i = 0; i < 100; i++) {
    const { rows } = await pool.query('SELECT count(*)::int AS c FROM bids WHERE lot_id = $1', [lotId]);
    if (rows[0].c >= n) return;
    await sleep(50);
  }
  throw new Error('persister did not catch up');
}

describe.each(engines)('engine: %s', (_name, make) => {
  let engine: BidEngine;
  beforeEach(async () => {
    await engine?.stop?.();
    await resetDb();
    engine = make();
    engine.start?.();
  });

  it('300 concurrent bids on one hot lot: one consistent winner, gap-free versions, no duplicates', async () => {
    const { users, teams, lots } = await seedAuction({ teams: 10, purse: 10_000_000 });
    const lotId = lots[0];
    // Every team fires 30 bids at once with escalating amounts; many will collide.
    const attempts = users.flatMap((u, ti) =>
      Array.from({ length: 30 }, (_, k) => ({ userId: u, amount: 1000 + (k * 10 + ti) * 100, key: uuid() })),
    );
    const results = await Promise.all(attempts.map((a) => engine.place({ lotId, userId: a.userId, amount: a.amount, idempotencyKey: a.key })));
    const accepted = results.filter((r) => r.ok);
    expect(accepted.length).toBeGreaterThan(0);
    for (const r of results) if (!r.ok) expect(['too_low', 'already_leading', 'contention']).toContain(r.reason);

    await settle(engine, lotId, accepted.length);
    const bids = (await pool.query('SELECT team_id, amount, lot_version FROM bids WHERE lot_id = $1 ORDER BY lot_version', [lotId])).rows;
    expect(bids.length).toBe(accepted.length);
    // Versions are 2..n+1 (lot opened at version 1) with no gaps => strictly serialized.
    bids.forEach((b, i) => expect(b.lot_version).toBe(i + 2));
    // Each accepted bid beats the previous one by at least the increment, and never self-outbids.
    for (let i = 1; i < bids.length; i++) {
      expect(bids[i].amount).toBeGreaterThanOrEqual(bids[i - 1].amount + 100);
      expect(bids[i].team_id).not.toBe(bids[i - 1].team_id);
    }
    const top = bids[bids.length - 1];
    const live = await engine.liveLot(lotId);
    expect(live!.currentPrice).toBe(top.amount);
    expect(live!.leadingTeamId).toBe(top.team_id);
    expect(teams).toContain(top.team_id);
  });

  it('idempotency: concurrent retries with the same key create exactly one bid', async () => {
    const { users, lots } = await seedAuction({ teams: 2, purse: 1_000_000 });
    const key = uuid();
    const rs = await Promise.all(Array.from({ length: 8 }, () => engine.place({ lotId: lots[0], userId: users[0], amount: 5000, idempotencyKey: key })));
    expect(rs.every((r) => r.ok)).toBe(true);
    expect(rs.filter((r) => r.ok && !r.duplicate).length).toBe(1);
    await settle(engine, lots[0], 1);
    const { rows } = await pool.query('SELECT count(*)::int AS c FROM bids WHERE idempotency_key = $1', [key]);
    expect(rows[0].c).toBe(1);
    // Someone else replaying the key is rejected.
    const other = await engine.place({ lotId: lots[0], userId: users[1], amount: 9000, idempotencyKey: key });
    expect(other.ok).toBe(false);
  });

  it('budget: a team cannot bid more than its remaining purse', async () => {
    const { users, lots } = await seedAuction({ teams: 2, purse: 50_000 });
    const r = await engine.place({ lotId: lots[0], userId: users[0], amount: 50_001, idempotencyKey: uuid() });
    expect(r).toMatchObject({ ok: false, reason: 'insufficient_purse' });
    const ok = await engine.place({ lotId: lots[0], userId: users[0], amount: 50_000, idempotencyKey: uuid() });
    expect(ok.ok).toBe(true);
  });

  it('anti-sniping: a bid pushes the end time to at least now + 10s', async () => {
    const { users, lots } = await seedAuction({ teams: 2, purse: 1_000_000 });
    await pool.query(`UPDATE lots SET ends_at = now() + interval '2 seconds' WHERE id = $1`, [lots[0]]);
    await engine.prime?.(lots[0]);
    const before = Date.now();
    const r = await engine.place({ lotId: lots[0], userId: users[0], amount: 2000, idempotencyKey: uuid() });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.lot.endsAt!).toBeGreaterThanOrEqual(before + 9_500);
  });

  it('rejects bids on closed lots and from non-participants', async () => {
    const { users, lots } = await seedAuction({ teams: 2, purse: 1_000_000 });
    const notOpen = await engine.place({ lotId: lots[1], userId: users[0], amount: 5000, idempotencyKey: uuid() });
    expect(notOpen.ok).toBe(false);
    const { rows } = await pool.query(`INSERT INTO users (email,name,password_hash) VALUES ('x@y.z','X','x') RETURNING id`);
    const outsider = await engine.place({ lotId: lots[0], userId: rows[0].id, amount: 5000, idempotencyKey: uuid() });
    expect(outsider).toMatchObject({ ok: false, reason: 'not_in_auction' });
  });
});

declare module '../src/bid/types.js' {
  interface BidEngine {
    prime?(lotId: number): Promise<boolean>;
  }
}
