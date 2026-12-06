import { redis, keys } from '../redis.js';

// Presence is eventually consistent by design: a sorted set of userId -> last-seen ms.
// Users not seen within TTL are treated as offline (covers crashed gateways).
const TTL_MS = 30_000;

export async function touch(auctionId: number, userId: number) {
  const k = keys.presence(auctionId);
  await redis.multi().zadd(k, Date.now(), String(userId)).pexpire(k, TTL_MS * 4).exec();
}

export async function leave(auctionId: number, userId: number) {
  await redis.zrem(keys.presence(auctionId), String(userId));
}

export async function online(auctionId: number): Promise<number[]> {
  const k = keys.presence(auctionId);
  await redis.zremrangebyscore(k, 0, Date.now() - TTL_MS);
  return (await redis.zrange(k, 0, -1)).map(Number);
}
