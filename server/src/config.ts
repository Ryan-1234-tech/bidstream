function int(name: string, def: number): number {
  const v = process.env[name];
  return v ? parseInt(v, 10) : def;
}

export type BidEngineName = 'postgres' | 'redis';
export type Role = 'gateway' | 'worker' | 'consumers';

const roles = (process.env.ROLES ?? 'gateway,worker,consumers')
  .split(',')
  .map((r) => r.trim())
  .filter(Boolean) as Role[];

export const config = {
  port: int('PORT', 8080),
  host: process.env.HOST ?? '0.0.0.0',
  nodeId: process.env.NODE_ID ?? process.env.RENDER_INSTANCE_ID ?? `node-${process.pid}`,
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://bid:bid@localhost:5432/bidstream',
  // Optional read replica for history / list queries. Falls back to primary.
  replicaUrl: process.env.DATABASE_REPLICA_URL || undefined,
  databaseSsl: process.env.DATABASE_SSL === 'true',
  dbPoolSize: int('DB_POOL_SIZE', 10),
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  jwtSecret: process.env.JWT_SECRET ?? 'dev-only-secret-change-me',
  corsOrigins: (process.env.CORS_ORIGINS ?? '*').split(',').map((s) => s.trim()),
  bidEngine: (process.env.BID_ENGINE ?? 'postgres') as BidEngineName,
  roles,
  rateLimitPerSec: int('RATE_LIMIT_PER_SEC', 5),
  rateLimitBurst: int('RATE_LIMIT_BURST', 5),
  lotGapSecs: int('LOT_GAP_SECS', 4),
  closerIntervalMs: int('CLOSER_INTERVAL_MS', 200),
  // Per-connection back-pressure thresholds (bytes buffered in the socket).
  wsDropThreshold: int('WS_DROP_THRESHOLD', 512 * 1024),
  wsKillThreshold: int('WS_KILL_THRESHOLD', 4 * 1024 * 1024),
  logLevel: process.env.LOG_LEVEL ?? 'info',
};

export const has = (r: Role) => config.roles.includes(r);
