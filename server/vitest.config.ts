import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    env: {
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://bid:bid@localhost:5432/bidstream_test',
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15',
      LOT_GAP_SECS: '0',
      LOG_LEVEL: 'warn',
      DB_POOL_SIZE: '20',
    },
  },
});
