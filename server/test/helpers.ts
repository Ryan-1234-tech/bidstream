import { randomUUID } from 'node:crypto';
import { pool } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { redis } from '../src/redis.js';

export async function resetDb() {
  await migrate(() => {});
  await pool.query('TRUNCATE audit_log, outbox, bids, lots, teams, auctions, users RESTART IDENTITY CASCADE');
  await redis.flushdb();
}

export async function seedAuction(opts: { teams: number; purse: number; players?: number; minIncrement?: number; basePrice?: number }) {
  const users: number[] = [];
  for (let i = 0; i < opts.teams; i++) {
    const { rows } = await pool.query(`INSERT INTO users (email, name, password_hash) VALUES ($1, $2, 'x') RETURNING id`, [
      `u${i}-${randomUUID()}@t.dev`,
      `User ${i}`,
    ]);
    users.push(rows[0].id);
  }
  const a = await pool.query(
    `INSERT INTO auctions (title, status, purse, min_increment, lot_duration_secs, created_by)
     VALUES ('Test', 'live', $1, $2, 30, $3) RETURNING id`,
    [opts.purse, opts.minIncrement ?? 100, users[0]],
  );
  const auctionId = a.rows[0].id as number;
  const teams: number[] = [];
  for (let i = 0; i < users.length; i++) {
    const t = await pool.query(`INSERT INTO teams (auction_id, owner_id, name, purse_remaining) VALUES ($1,$2,$3,$4) RETURNING id`, [
      auctionId,
      users[i],
      `Team ${i}`,
      opts.purse,
    ]);
    teams.push(t.rows[0].id);
  }
  const lots: number[] = [];
  for (let i = 0; i < (opts.players ?? 2); i++) {
    const bp = opts.basePrice ?? 1000;
    const l = await pool.query(
      `INSERT INTO lots (auction_id, lot_order, player_name, base_price, current_price, status) VALUES ($1,$2,$3,$4,$4,'pending') RETURNING id`,
      [auctionId, i + 1, `Player ${i + 1}`, bp],
    );
    lots.push(l.rows[0].id);
  }
  // Open lot 1 now.
  await pool.query(
    `UPDATE lots SET status='open', opens_at = now() - interval '1 second', ends_at = now() + interval '30 seconds', version = 1 WHERE id = $1`,
    [lots[0]],
  );
  return { auctionId, users, teams, lots };
}

export const uuid = () => randomUUID();
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
