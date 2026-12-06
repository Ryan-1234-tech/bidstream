import { Redis } from 'ioredis';
import { config } from './config.js';

function make(name: string) {
  const r = new Redis(config.redisUrl, {
    connectionName: `bidstream-${name}-${config.nodeId}`.replace(/[^\w-]/g, '_'),
    maxRetriesPerRequest: name.startsWith('block') ? null : 3,
  });
  r.on('error', (e) => console.error(`[redis:${name}]`, e.message));
  return r;
}

/** Commands (cache, rate limits, presence, Lua arbiter). */
export const redis = make('cmd');
/** Publisher for the per-auction fan-out channel. */
export const pub = make('pub');
/** Dedicated subscriber connection (a subscribed connection can't run other commands). */
export const sub = make('sub');
/** New connection for blocking stream reads (XREADGROUP BLOCK). */
export const blocking = (name: string) => make(`block-${name}`);

export const keys = {
  lot: (id: number) => `lot:${id}`,
  events: (auctionId: number) => `auction:${auctionId}:events`,
  presence: (auctionId: number) => `presence:${auctionId}`,
  rateLimit: (userId: number) => `ratelimit:${userId}`,
  stream: 'bid-events',
  // Redis-arbiter engine keys
  arbLot: (id: number) => `arb:lot:${id}`,
  arbPurse: (auctionId: number) => `arb:purse:${auctionId}`,
  arbIdem: (key: string) => `arb:idem:${key}`,
  persistStream: 'bids-persist',
};

export async function closeRedis() {
  await Promise.allSettled([redis.quit(), pub.quit(), sub.quit()]);
}
