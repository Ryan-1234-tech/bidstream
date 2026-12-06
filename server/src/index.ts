import { buildApp } from './app.js';
import { config, has } from './config.js';
import { closeDb } from './db.js';
import { migrate } from './migrate.js';
import { closeRedis } from './redis.js';
import { engine } from './bid/index.js';
import { closeAllSockets, startHeartbeat } from './gateway.js';
import { startWorkers, stopWorkers } from './workers/index.js';
import { startConsumers, stopConsumers } from './consumers/index.js';

const app = await buildApp();

if (process.env.SKIP_MIGRATIONS !== 'true') await migrate((m) => app.log.info(m));

// One binary, several roles. On a single free instance everything runs together;
// in docker-compose, gateways and workers are scaled separately.
if (has('worker')) {
  startWorkers();
  engine.start?.(); // redis engine: async persister
}
if (has('consumers')) startConsumers();
const hb = has('gateway') ? startHeartbeat() : null;

await app.listen({ port: config.port, host: config.host });
app.log.info({ roles: config.roles, engine: engine.name, node: config.nodeId }, 'bidstream up');

async function shutdown(sig: string) {
  app.log.info(`${sig}: shutting down`);
  if (hb) clearInterval(hb);
  closeAllSockets();
  stopWorkers();
  stopConsumers();
  await engine.stop?.();
  await app.close();
  await closeRedis();
  await closeDb();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
