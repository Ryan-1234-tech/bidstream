import type { Redis } from 'ioredis';
import { pool } from '../db.js';
import { publish } from '../lib/events.js';
import { metrics } from '../lib/metrics.js';
import { blocking, keys, redis } from '../redis.js';

export type StreamEvent = { outboxId: number; key: string; payload: any };
type Handler = (e: StreamEvent) => Promise<void>;

let running = false;
const conns: Redis[] = [];

/**
 * A consumer group on the "bid-events" stream (Kafka-style: each group gets every event,
 * members of a group share the work). Pending entries are re-read on restart, so
 * processing is at-least-once; every handler is idempotent on outboxId.
 */
async function runGroup(group: string, handler: Handler) {
  const conn = blocking(group);
  conns.push(conn);
  await conn.xgroup('CREATE', keys.stream, group, '0', 'MKSTREAM').catch(() => {});
  const consumer = `${group}-${process.pid}`;
  let cursor = '0';
  while (running) {
    try {
      const res = (await conn.xreadgroup('GROUP', group, consumer, 'COUNT', 100, 'BLOCK', 2000, 'STREAMS', keys.stream, cursor)) as
        | [string, [string, string[]][]][]
        | null;
      const entries = res?.[0]?.[1] ?? [];
      if (cursor === '0' && entries.length === 0) {
        cursor = '>';
        continue;
      }
      for (const [id, flat] of entries) {
        const f: Record<string, string> = {};
        for (let i = 0; i < flat.length; i += 2) f[flat[i]] = flat[i + 1];
        try {
          await handler({ outboxId: Number(f.outbox_id), key: f.key, payload: JSON.parse(f.payload) });
          metrics.consumerProcessed.inc({ group });
        } catch (e) {
          console.error(`[${group}] handler failed for ${id}`, (e as Error).message);
        }
        await conn.xack(keys.stream, group, id);
      }
    } catch (e) {
      if (!running) break;
      console.error(`[${group}]`, (e as Error).message);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** Dedupe helper: true the first time a group sees an outbox id. */
async function firstTime(group: string, outboxId: number) {
  return (await redis.set(`seen:${group}:${outboxId}`, '1', 'EX', 86400, 'NX')) === 'OK';
}

// ---- Analytics: bids/sec, total bids, top spenders ----
export const analyticsKeys = {
  totals: (a: number) => `analytics:${a}`,
  perSec: (a: number, sec: number) => `analytics:${a}:bps:${sec}`,
  spend: (a: number) => `analytics:${a}:spend`,
};

const analytics: Handler = async ({ outboxId, payload: p }) => {
  if (!(await firstTime('analytics', outboxId))) return;
  const a = p.auctionId as number;
  if (p.type === 'bid') {
    const sec = Math.floor((p.at ?? Date.now()) / 1000);
    await redis
      .multi()
      .hincrby(analyticsKeys.totals(a), 'bids', 1)
      .incr(analyticsKeys.perSec(a, sec))
      .expire(analyticsKeys.perSec(a, sec), 300)
      .exec();
  } else if (p.type === 'lot_sold') {
    await redis
      .multi()
      .hincrby(analyticsKeys.totals(a), 'sold', 1)
      .hincrby(analyticsKeys.totals(a), 'spent', p.price)
      .zincrby(analyticsKeys.spend(a), p.price, String(p.teamId))
      .exec();
  } else if (p.type === 'lot_unsold') {
    await redis.hincrby(analyticsKeys.totals(a), 'unsold', 1);
  }
};

// ---- Notifications: "You were outbid!", "You won X" (delivered only to that team's sockets) ----
const notifications: Handler = async ({ outboxId, payload: p }) => {
  if (!(await firstTime('notifications', outboxId))) return;
  if (p.type === 'bid' && p.prevTeamId && p.prevTeamId !== p.teamId) {
    await publish(p.auctionId, {
      type: 'notify',
      targetTeamId: p.prevTeamId,
      kind: 'outbid',
      lotId: p.lotId,
      playerName: p.playerName,
      amount: p.amount,
      byTeamId: p.teamId,
    });
  } else if (p.type === 'lot_sold' && p.teamId) {
    await publish(p.auctionId, { type: 'notify', targetTeamId: p.teamId, kind: 'won', lotId: p.lotId, playerName: p.playerName, amount: p.price });
  }
};

// ---- Audit log: append-only record in Postgres, idempotent via UNIQUE(source_outbox_id) ----
const audit: Handler = async ({ outboxId, payload: p }) => {
  await pool.query(
    `INSERT INTO audit_log (source_outbox_id, event_type, auction_id, lot_id, payload)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (source_outbox_id) DO NOTHING`,
    [outboxId, p.type, p.auctionId ?? null, p.lotId ?? null, JSON.stringify(p)],
  );
};

export function startConsumers() {
  running = true;
  void runGroup('analytics', analytics);
  void runGroup('notifications', notifications);
  void runGroup('audit', audit);
}

export function stopConsumers() {
  running = false;
  for (const c of conns) c.disconnect();
}
