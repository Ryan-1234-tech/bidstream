import pg from 'pg';
import { config } from './config.js';

// BIGINT (int8) -> JS number. Paise values stay far below 2^53 (₹90 trillion).
pg.types.setTypeParser(20, (v) => parseInt(v, 10));

function makePool(url: string, max: number) {
  return new pg.Pool({
    connectionString: url,
    max,
    ssl: config.databaseSsl ? { rejectUnauthorized: false } : undefined,
  });
}

export const pool = makePool(config.databaseUrl, config.dbPoolSize);
/** Read replica (bid history, lists). Same as primary when no replica configured. */
export const replica = config.replicaUrl ? makePool(config.replicaUrl, config.dbPoolSize) : pool;

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function closeDb() {
  await pool.end();
  if (replica !== pool) await replica.end();
}
