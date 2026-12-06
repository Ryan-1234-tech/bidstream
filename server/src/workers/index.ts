import { config } from '../config.js';
import { pool, tx } from '../db.js';
import { closeOneDueLot } from '../lots.js';
import { metrics } from '../lib/metrics.js';
import { redis, keys } from '../redis.js';

const STREAM_MAXLEN = process.env.EVENT_STREAM_MAXLEN ?? '100000';
let running = false;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Server-side countdown: closes expired lots. Clients only *display* the timer. */
async function closerLoop() {
  while (running) {
    try {
      // Drain everything that's due, then wait.
      while (running && (await closeOneDueLot()));
    } catch (e) {
      console.error('[closer]', (e as Error).message);
    }
    await sleep(config.closerIntervalMs);
  }
}

/**
 * Transactional outbox relay: rows were written in the same transaction as the bid,
 * so an event exists iff the bid committed. We publish to the stream, then mark them.
 * Crash between XADD and UPDATE => re-publish (at-least-once); consumers dedupe by outbox id.
 */
export async function relayOutboxOnce(limit = 500): Promise<number> {
  return tx(async (c) => {
    const { rows } = await c.query(
      `SELECT id, topic, partition_key, payload FROM outbox
        WHERE published = false ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [limit],
    );
    if (rows.length === 0) return 0;
    const p = redis.pipeline();
    for (const r of rows) {
      p.xadd(keys.stream, 'MAXLEN', '~', STREAM_MAXLEN, '*', 'outbox_id', String(r.id), 'key', r.partition_key, 'payload', JSON.stringify(r.payload));
    }
    const out = await p.exec();
    const failed = out?.find(([err]) => err);
    if (failed) throw failed[0];
    await c.query(`UPDATE outbox SET published = true WHERE id = ANY($1::bigint[])`, [rows.map((r) => r.id)]);
    metrics.outboxRelayed.inc(rows.length);
    return rows.length;
  });
}

async function relayLoop() {
  while (running) {
    let n = 0;
    try {
      n = await relayOutboxOnce();
    } catch (e) {
      console.error('[outbox]', (e as Error).message);
    }
    await sleep(n > 0 ? 5 : 100);
  }
}

async function janitorLoop() {
  while (running) {
    await pool.query(`DELETE FROM outbox WHERE published AND created_at < now() - interval '1 day'`).catch(() => {});
    await sleep(10 * 60_000);
  }
}

export function startWorkers() {
  running = true;
  void closerLoop();
  void relayLoop();
  void janitorLoop();
}

export function stopWorkers() {
  running = false;
}
