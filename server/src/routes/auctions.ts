import type { FastifyInstance } from 'fastify';
import { pool, replica, tx } from '../db.js';
import { placeBid } from '../bid/index.js';
import { analyticsKeys } from '../consumers/index.js';
import { publish } from '../lib/events.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { auctionSnapshot, startAuction } from '../lots.js';
import { redis } from '../redis.js';

const idParam = { type: 'object', required: ['id'], properties: { id: { type: 'integer', minimum: 1 } } } as const;
const paise = { type: 'integer', minimum: 1, maximum: 1e15 } as const;

export async function auctionRoutes(app: FastifyInstance) {
  const auth = { onRequest: [app.authenticate] };

  app.post(
    '/api/auctions',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          required: ['title', 'purse', 'players'],
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 100 },
            purse: paise,
            minIncrement: paise,
            lotDurationSecs: { type: 'integer', minimum: 5, maximum: 600 },
            bidExtensionSecs: { type: 'integer', minimum: 1, maximum: 120 },
            maxTeams: { type: 'integer', minimum: 2, maximum: 50 },
            teamName: { type: 'string', minLength: 1, maxLength: 40 },
            players: {
              type: 'array',
              minItems: 1,
              maxItems: 300,
              items: {
                type: 'object',
                required: ['name', 'basePrice'],
                properties: {
                  name: { type: 'string', minLength: 1, maxLength: 80 },
                  role: { type: 'string', maxLength: 40 },
                  basePrice: paise,
                },
              },
            },
          },
        },
      },
    },
    async (req) => {
      const b = req.body as any;
      const userId = req.user.sub;
      const id = await tx(async (c) => {
        const { rows } = await c.query(
          `INSERT INTO auctions (title, status, purse, min_increment, lot_duration_secs, bid_extension_secs, max_teams, created_by)
           VALUES ($1, 'scheduled', $2, COALESCE($3, 500000), COALESCE($4, 20), COALESCE($5, 10), COALESCE($6, 10), $7) RETURNING id`,
          [b.title.trim(), b.purse, b.minIncrement ?? null, b.lotDurationSecs ?? null, b.bidExtensionSecs ?? null, b.maxTeams ?? null, userId],
        );
        const auctionId = rows[0].id as number;
        for (const p of b.players) if (p.basePrice > b.purse) throw badRequest('base_price_exceeds_purse', `${p.name}: base price exceeds team purse`);
        await c.query(
          `INSERT INTO lots (auction_id, lot_order, player_name, role, base_price, current_price, status)
           SELECT $1, o, n, r, bp, bp, 'pending'
             FROM unnest($2::text[], $3::text[], $4::bigint[]) WITH ORDINALITY AS x(n, r, bp, o)`,
          [auctionId, b.players.map((p: any) => p.name.trim()), b.players.map((p: any) => p.role ?? null), b.players.map((p: any) => p.basePrice)],
        );
        if (b.teamName) {
          await c.query(`INSERT INTO teams (auction_id, owner_id, name, purse_remaining) VALUES ($1, $2, $3, $4)`, [auctionId, userId, b.teamName.trim(), b.purse]);
        }
        return auctionId;
      });
      return { id };
    },
  );

  app.get('/api/auctions', auth, async (req) => {
    const userId = req.user.sub;
    // Lists are read from the replica: slightly stale is fine here.
    const { rows } = await replica.query(
      `SELECT a.id, a.title, a.status, a.purse, a.created_at, a.created_by, u.name AS creator_name,
              (SELECT count(*)::int FROM teams t WHERE t.auction_id = a.id) AS team_count,
              (SELECT count(*)::int FROM lots l WHERE l.auction_id = a.id) AS lot_count,
              (a.created_by = $1 OR EXISTS (SELECT 1 FROM teams t WHERE t.auction_id = a.id AND t.owner_id = $1)) AS mine
         FROM auctions a JOIN users u ON u.id = a.created_by
        WHERE a.created_by = $1
           OR EXISTS (SELECT 1 FROM teams t WHERE t.auction_id = a.id AND t.owner_id = $1)
           OR a.status IN ('scheduled', 'live')
        ORDER BY (a.status = 'live') DESC, a.created_at DESC
        LIMIT 50`,
      [userId],
    );
    return {
      auctions: rows.map((r) => ({
        id: r.id,
        title: r.title,
        status: r.status,
        purse: r.purse,
        createdAt: r.created_at.getTime(),
        creatorName: r.creator_name,
        teamCount: r.team_count,
        lotCount: r.lot_count,
        mine: r.mine,
      })),
    };
  });

  app.get('/api/auctions/:id', { ...auth, schema: { params: idParam } }, async (req) => {
    const { id } = req.params as { id: number };
    const snap = await auctionSnapshot(id, req.user.sub);
    if (!snap) throw notFound();
    return snap;
  });

  app.post(
    '/api/auctions/:id/join',
    {
      ...auth,
      schema: { params: idParam, body: { type: 'object', required: ['teamName'], properties: { teamName: { type: 'string', minLength: 1, maxLength: 40 } } } },
    },
    async (req) => {
      const { id } = req.params as { id: number };
      const { teamName } = req.body as { teamName: string };
      const team = await tx(async (c) => {
        const a = await c.query(`SELECT status, purse, max_teams FROM auctions WHERE id = $1 FOR UPDATE`, [id]);
        if (!a.rows[0]) throw notFound();
        if (a.rows[0].status === 'ended') throw badRequest('auction_ended');
        const n = await c.query(`SELECT count(*)::int AS n FROM teams WHERE auction_id = $1`, [id]);
        if (n.rows[0].n >= a.rows[0].max_teams) throw conflict('auction_full');
        try {
          const { rows } = await c.query(
            `INSERT INTO teams (auction_id, owner_id, name, purse_remaining) VALUES ($1, $2, $3, $4) RETURNING id, name, purse_remaining`,
            [id, req.user.sub, teamName.trim(), a.rows[0].purse],
          );
          return rows[0];
        } catch (e: any) {
          if (e.code === '23505') throw conflict(e.constraint?.includes('name') ? 'team_name_taken' : 'already_joined');
          throw e;
        }
      });
      const view = { id: team.id, name: team.name, ownerId: req.user.sub, ownerName: req.user.name, purseRemaining: team.purse_remaining };
      await publish(id, { type: 'team_joined', team: view });
      return { team: view };
    },
  );

  app.post('/api/auctions/:id/start', { ...auth, schema: { params: idParam } }, async (req) => {
    const { id } = req.params as { id: number };
    await startAuction(id, req.user.sub);
    return { ok: true };
  });

  // Full bid history (paginated, served from the read replica).
  app.get(
    '/api/auctions/:id/bids',
    {
      ...auth,
      schema: {
        params: idParam,
        querystring: {
          type: 'object',
          properties: { lotId: { type: 'integer' }, before: { type: 'integer' }, limit: { type: 'integer', minimum: 1, maximum: 500 } },
        },
      },
    },
    async (req) => {
      const { id } = req.params as { id: number };
      const q = req.query as { lotId?: number; before?: number; limit?: number };
      const { rows } = await replica.query(
        `SELECT b.id, b.lot_id, b.team_id, b.amount, b.lot_version, b.created_at, l.player_name, t.name AS team_name
           FROM bids b JOIN lots l ON l.id = b.lot_id JOIN teams t ON t.id = b.team_id
          WHERE l.auction_id = $1 AND ($2::bigint IS NULL OR b.lot_id = $2) AND ($3::bigint IS NULL OR b.id < $3)
          ORDER BY b.id DESC LIMIT $4`,
        [id, q.lotId ?? null, q.before ?? null, q.limit ?? 100],
      );
      return {
        bids: rows.map((b) => ({
          id: b.id,
          lotId: b.lot_id,
          teamId: b.team_id,
          teamName: b.team_name,
          playerName: b.player_name,
          amount: b.amount,
          version: b.lot_version,
          at: b.created_at.getTime(),
        })),
      };
    },
  );

  app.get('/api/auctions/:id/analytics', { ...auth, schema: { params: idParam } }, async (req) => {
    const { id } = req.params as { id: number };
    const now = Math.floor(Date.now() / 1000);
    const secs = Array.from({ length: 30 }, (_, i) => now - 29 + i);
    const [totals, perSec, spend] = await Promise.all([
      redis.hgetall(analyticsKeys.totals(id)),
      redis.mget(secs.map((s) => analyticsKeys.perSec(id, s))),
      redis.zrevrange(analyticsKeys.spend(id), 0, 9, 'WITHSCORES'),
    ]);
    const top: { teamId: number; spent: number }[] = [];
    for (let i = 0; i < spend.length; i += 2) top.push({ teamId: Number(spend[i]), spent: Number(spend[i + 1]) });
    return {
      totalBids: Number(totals.bids ?? 0),
      sold: Number(totals.sold ?? 0),
      unsold: Number(totals.unsold ?? 0),
      totalSpent: Number(totals.spent ?? 0),
      bidsPerSecond: secs.map((s, i) => ({ t: s * 1000, n: Number(perSec[i] ?? 0) })),
      topSpenders: top,
    };
  });

  app.get('/api/auctions/:id/audit', { ...auth, schema: { params: idParam } }, async (req) => {
    const { id } = req.params as { id: number };
    const { rows } = await replica.query(
      `SELECT id, event_type, lot_id, payload, recorded_at FROM audit_log WHERE auction_id = $1 ORDER BY id DESC LIMIT 100`,
      [id],
    );
    return { events: rows.map((r) => ({ id: r.id, type: r.event_type, lotId: r.lot_id, payload: r.payload, at: r.recorded_at.getTime() })) };
  });

  // REST bid endpoint (same code path as the WebSocket "bid" message). Safe to retry with the same key.
  app.post(
    '/api/lots/:id/bids',
    {
      ...auth,
      schema: {
        params: idParam,
        body: {
          type: 'object',
          required: ['amount', 'idempotencyKey'],
          properties: { amount: paise, idempotencyKey: { type: 'string', format: 'uuid' } },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: number };
      const { amount, idempotencyKey } = req.body as { amount: number; idempotencyKey: string };
      const res = await placeBid(req.user.sub, id, amount, idempotencyKey);
      if (!res.ok) reply.code(res.reason === 'rate_limited' ? 429 : res.reason === 'not_found' ? 404 : 409);
      return res;
    },
  );

  // Liveness for load balancers; checks both stores.
  app.get('/healthz', { logLevel: 'warn' }, async () => {
    await pool.query('SELECT 1');
    await redis.ping();
    return { ok: true };
  });
}
