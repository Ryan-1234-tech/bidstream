import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

export const metrics = {
  bids: new client.Counter({
    name: 'bidstream_bids_total',
    help: 'Bid attempts by result',
    labelNames: ['result', 'engine'] as const,
    registers: [registry],
  }),
  bidLatency: new client.Histogram({
    name: 'bidstream_bid_processing_seconds',
    help: 'Time to arbitrate a bid (validate + commit), excluding broadcast',
    labelNames: ['engine'] as const,
    buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers: [registry],
  }),
  fanoutDelay: new client.Histogram({
    name: 'bidstream_fanout_delay_seconds',
    help: 'Delay from event publish to gateway delivery',
    buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.5, 1],
    registers: [registry],
  }),
  wsConnections: new client.Gauge({ name: 'bidstream_ws_connections', help: 'Open WebSocket connections', registers: [registry] }),
  wsDropped: new client.Counter({
    name: 'bidstream_ws_messages_dropped_total',
    help: 'Messages dropped for slow consumers',
    registers: [registry],
  }),
  wsKilled: new client.Counter({
    name: 'bidstream_ws_slow_consumer_disconnects_total',
    help: 'Connections closed because their send buffer was too large',
    registers: [registry],
  }),
  eventsPublished: new client.Counter({
    name: 'bidstream_events_published_total',
    help: 'Room events published to Redis pub/sub',
    labelNames: ['type'] as const,
    registers: [registry],
  }),
  rateLimited: new client.Counter({ name: 'bidstream_rate_limited_total', help: 'Bids rejected by the rate limiter', registers: [registry] }),
  outboxRelayed: new client.Counter({ name: 'bidstream_outbox_relayed_total', help: 'Outbox rows published to the stream', registers: [registry] }),
  consumerProcessed: new client.Counter({
    name: 'bidstream_consumer_events_total',
    help: 'Events processed by stream consumers',
    labelNames: ['group'] as const,
    registers: [registry],
  }),
  lotsClosed: new client.Counter({
    name: 'bidstream_lots_closed_total',
    help: 'Lots closed by outcome',
    labelNames: ['outcome'] as const,
    registers: [registry],
  }),
};
