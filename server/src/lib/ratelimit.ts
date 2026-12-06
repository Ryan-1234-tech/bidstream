import { redis, keys } from '../redis.js';
import { config } from '../config.js';

// Token bucket, atomic in Redis so every gateway shares one bucket per user.
// Uses Redis server TIME so gateway clock skew doesn't matter.
const TOKEN_BUCKET = `
local key      = KEYS[1]
local rate     = tonumber(ARGV[1])
local capacity = tonumber(ARGV[2])
local t        = redis.call('TIME')
local now      = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local b        = redis.call('HMGET', key, 'tokens', 'ts')
local tokens   = tonumber(b[1]) or capacity
local ts       = tonumber(b[2]) or now
tokens = math.min(capacity, tokens + (now - ts) * rate / 1000)
local allowed = 0
if tokens >= 1 then tokens = tokens - 1; allowed = 1 end
redis.call('HSET', key, 'tokens', tostring(tokens), 'ts', now)
redis.call('PEXPIRE', key, math.ceil(capacity / rate * 1000) + 1000)
return allowed
`;

export async function allowBid(userId: number): Promise<boolean> {
  if (config.rateLimitPerSec <= 0) return true;
  const r = await redis.eval(TOKEN_BUCKET, 1, keys.rateLimit(userId), config.rateLimitPerSec, config.rateLimitBurst);
  return r === 1;
}
