import { config } from '../config.js';
import { publish } from '../lib/events.js';
import { metrics } from '../lib/metrics.js';
import { allowBid } from '../lib/ratelimit.js';
import { cacheLot } from './common.js';
import { OptimisticEngine } from './optimisticEngine.js';
import { PgEngine } from './pgEngine.js';
import { RedisEngine } from './redisEngine.js';
import type { BidEngine, BidResult } from './types.js';

function makeEngine(): BidEngine {
  switch (config.bidEngine) {
    case 'redis':
      return new RedisEngine();
    case 'optimistic' as string:
      return new OptimisticEngine();
    default:
      return new PgEngine();
  }
}

export const engine: BidEngine = makeEngine();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function placeBid(userId: number, lotId: unknown, amount: unknown, idempotencyKey: unknown): Promise<BidResult> {
  if (
    typeof lotId !== 'number' ||
    !Number.isSafeInteger(lotId) ||
    typeof amount !== 'number' ||
    !Number.isSafeInteger(amount) ||
    amount <= 0 ||
    typeof idempotencyKey !== 'string' ||
    !UUID.test(idempotencyKey)
  ) {
    metrics.bids.inc({ result: 'invalid', engine: engine.name });
    return { ok: false, reason: 'invalid' };
  }
  if (!(await allowBid(userId))) {
    metrics.rateLimited.inc();
    metrics.bids.inc({ result: 'rate_limited', engine: engine.name });
    return { ok: false, reason: 'rate_limited' };
  }

  const stop = metrics.bidLatency.startTimer({ engine: engine.name });
  const res = await engine.place({ lotId, userId, amount, idempotencyKey });
  stop();
  metrics.bids.inc({ result: res.ok ? (res.duplicate ? 'duplicate' : 'accepted') : res.reason, engine: engine.name });

  if (res.ok && !res.duplicate) {
    if (engine.name !== 'redis') await cacheLot(res.lot);
    // Fan out to every gateway. The event carries the full lot state + version,
    // so clients can drop stale/out-of-order events and recover from dropped ones.
    await publish(res.auctionId, { type: 'bid', lot: res.lot, bid: res.bid });
  }
  return res;
}
