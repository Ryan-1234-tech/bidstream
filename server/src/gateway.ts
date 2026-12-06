import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { config } from './config.js';
import { pool } from './db.js';
import { placeBid } from './bid/index.js';
import { publish, type RoomEvent } from './lib/events.js';
import { metrics } from './lib/metrics.js';
import * as presence from './lib/presence.js';
import { auctionSnapshot } from './lots.js';
import { keys, sub } from './redis.js';
import type { JwtUser } from './routes/auth.js';

/**
 * Stateless WebSocket gateway. Any node can serve any client: room membership is local,
 * and every room event comes through Redis pub/sub, so a bid accepted on node 2
 * reaches sockets on nodes 1 and 3. No sticky sessions needed after the upgrade.
 */

interface Conn {
  ws: WebSocket;
  user: JwtUser;
  auctionId: number | null;
  teamId: number | null;
  alive: boolean;
}

const rooms = new Map<number, Set<Conn>>();
const channelRe = /^auction:(\d+):events$/;
// Event types that are safe to drop for slow clients: each one carries full state,
// and the next one (or a snapshot on reconnect) supersedes it.
const DROPPABLE = new Set(['bid', 'presence', 'notify']);

function send(c: Conn, msg: unknown, droppable = false) {
  const ws = c.ws;
  if (ws.readyState !== ws.OPEN) return;
  if (ws.bufferedAmount > config.wsKillThreshold) {
    metrics.wsKilled.inc();
    ws.terminate(); // hopeless consumer; it will reconnect and get a fresh snapshot
    return;
  }
  if (droppable && ws.bufferedAmount > config.wsDropThreshold) {
    metrics.wsDropped.inc();
    return;
  }
  ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
}

sub.on('message', (channel: string, raw: string) => {
  const m = channelRe.exec(channel);
  if (!m) return;
  const room = rooms.get(Number(m[1]));
  if (!room || room.size === 0) return;
  let ev: RoomEvent;
  try {
    ev = JSON.parse(raw);
  } catch {
    return;
  }
  metrics.fanoutDelay.observe(Math.max(0, Date.now() - ev.ts) / 1000);
  const droppable = DROPPABLE.has(ev.type);
  for (const c of room) {
    if (ev.targetTeamId != null && c.teamId !== ev.targetTeamId) continue;
    send(c, raw, droppable);
  }
});

async function joinRoom(c: Conn, auctionId: number) {
  let room = rooms.get(auctionId);
  if (!room) {
    room = new Set();
    rooms.set(auctionId, room);
    // Subscribe only to rooms this node actually serves (no cluster-wide firehose).
    await sub.subscribe(keys.events(auctionId));
  }
  room.add(c);
  c.auctionId = auctionId;
}

async function leaveRoom(c: Conn) {
  const id = c.auctionId;
  if (id == null) return;
  const room = rooms.get(id);
  room?.delete(c);
  c.auctionId = null;
  if (room && room.size === 0) {
    rooms.delete(id);
    await sub.unsubscribe(keys.events(id)).catch(() => {});
  }
  const stillHere = room && [...room].some((o) => o.user.sub === c.user.sub);
  if (!stillHere) {
    await presence.leave(id, c.user.sub).catch(() => {});
    schedulePresence(id);
  }
}

// Presence broadcasts are coalesced per room so a reconnect storm doesn't flood the channel.
const presenceTimers = new Map<number, NodeJS.Timeout>();
function schedulePresence(auctionId: number) {
  if (presenceTimers.has(auctionId)) return;
  presenceTimers.set(
    auctionId,
    setTimeout(async () => {
      presenceTimers.delete(auctionId);
      try {
        const ids = await presence.online(auctionId);
        const users = ids.length ? (await pool.query(`SELECT id, name FROM users WHERE id = ANY($1::bigint[])`, [ids])).rows : [];
        await publish(auctionId, { type: 'presence', online: users });
      } catch (e) {
        console.error('[presence]', (e as Error).message);
      }
    }, 500),
  );
}

export async function gatewayRoutes(app: FastifyInstance) {
  app.get('/ws', { websocket: true }, (ws: WebSocket) => {
    let conn: Conn | null = null;
    metrics.wsConnections.inc();
    const authTimer = setTimeout(() => ws.close(4001, 'auth timeout'), 10_000);

    ws.on('pong', () => {
      if (conn) conn.alive = true;
    });

    ws.on('message', async (data) => {
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      try {
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', t: msg.t, serverTime: Date.now() }));
          return;
        }
        if (msg.type === 'hello') {
          // Auth in the first message rather than the URL, so tokens don't end up in proxy logs.
          let user: JwtUser;
          try {
            user = app.jwt.verify<JwtUser>(msg.token);
          } catch {
            ws.close(4001, 'unauthorized');
            return;
          }
          clearTimeout(authTimer);
          const auctionId = Number(msg.auctionId);
          const snap = await auctionSnapshot(auctionId, user.sub);
          if (!snap) {
            ws.send(JSON.stringify({ type: 'error', code: 'not_found' }));
            ws.close(4004, 'not found');
            return;
          }
          if (conn) await leaveRoom(conn);
          conn = { ws, user, auctionId: null, teamId: snap.myTeamId, alive: true };
          await joinRoom(conn, auctionId);
          await presence.touch(auctionId, user.sub);
          if (!snap.online.some((u) => u.id === user.sub)) snap.online.push({ id: user.sub, name: user.name });
          ws.send(JSON.stringify({ type: 'snapshot', ...snap }));
          schedulePresence(auctionId);
          return;
        }
        if (!conn) {
          ws.send(JSON.stringify({ type: 'error', code: 'say_hello_first' }));
          return;
        }
        if (msg.type === 'resync' && conn.auctionId != null) {
          const snap = await auctionSnapshot(conn.auctionId, conn.user.sub);
          conn.teamId = snap?.myTeamId ?? null;
          ws.send(JSON.stringify({ type: 'snapshot', ...snap }));
          return;
        }
        if (msg.type === 'bid') {
          const res = await placeBid(conn.user.sub, msg.lotId, msg.amount, msg.idempotencyKey);
          if (res.ok && conn.teamId == null) conn.teamId = res.bid.teamId;
          send(conn, { type: 'bid_result', idempotencyKey: msg.idempotencyKey, ...res });
          return;
        }
      } catch (e) {
        app.log.error(e);
        send(conn ?? ({ ws } as Conn), { type: 'error', code: 'internal' });
      }
    });

    ws.on('close', async () => {
      clearTimeout(authTimer);
      metrics.wsConnections.dec();
      if (conn) await leaveRoom(conn);
    });
    ws.on('error', () => {});
  });
}

/** Heartbeat: ping sockets (drop dead ones) and refresh presence TTLs. */
export function startHeartbeat() {
  return setInterval(async () => {
    for (const [auctionId, room] of rooms) {
      const users = new Set<number>();
      for (const c of room) {
        if (!c.alive) {
          c.ws.terminate();
          continue;
        }
        c.alive = false;
        c.ws.ping();
        users.add(c.user.sub);
      }
      for (const u of users) await presence.touch(auctionId, u).catch(() => {});
    }
  }, 10_000);
}

export function closeAllSockets() {
  for (const room of rooms.values()) for (const c of room) c.ws.close(1012, 'server restarting');
}
