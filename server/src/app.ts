import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { config } from './config.js';
import { HttpError } from './lib/errors.js';
import { registry } from './lib/metrics.js';
import { authPlugin, authRoutes } from './routes/auth.js';
import { auctionRoutes } from './routes/auctions.js';
import { gatewayRoutes } from './gateway.js';

export async function buildApp() {
  const app = Fastify({
    logger: { level: config.logLevel },
    trustProxy: true,
    ajv: { customOptions: { coerceTypes: 'array', removeAdditional: true } },
  });

  await app.register(cors, {
    origin: config.corsOrigins.includes('*')
      ? true
      : (origin, cb) => {
          // Allow configured origins plus Vercel preview deployments of this project.
          if (!origin || config.corsOrigins.some((o) => (o.startsWith('*.') ? origin.endsWith(o.slice(1)) : o === origin))) cb(null, true);
          else cb(new Error('origin not allowed'), false);
        },
  });
  await app.register(websocket, { options: { maxPayload: 16 * 1024 } });
  await app.register(authPlugin);

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.code, message: err.message });
    if (err.validation) return reply.code(400).send({ error: 'validation', message: err.message });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.code ?? 'bad_request', message: err.message });
    reply.log.error(err);
    return reply.code(500).send({ error: 'internal', message: 'Internal error' });
  });

  app.get('/', async () => ({ service: 'bidstream-api', node: config.nodeId, engine: config.bidEngine, roles: config.roles }));
  app.get('/metrics', async (_req, reply) => {
    reply.header('content-type', registry.contentType);
    return registry.metrics();
  });

  await app.register(authRoutes);
  await app.register(auctionRoutes);
  await app.register(gatewayRoutes);
  return app;
}
