// End-to-end smoke test against a running server: REST + WebSocket + timers + consumers.
// Usage: API_URL=http://localhost:8080 node scripts/smoke.mjs
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

const API = process.env.API_URL ?? 'http://localhost:8080';
const WS = API.replace(/^http/, 'ws') + '/ws';

async function call(path, body, token, method = body ? 'POST' : 'GET') {
  const r = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json();
  if (!r.ok && !j.reason) throw new Error(`${path} ${r.status} ${JSON.stringify(j)}`);
  return j;
}

function connect(token, auctionId, name, log) {
  return new Promise((resolve) => {
    const ws = new WebSocket(WS);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', token, auctionId })));
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      log.push({ who: name, ...m });
      if (m.type === 'snapshot') resolve(ws);
    });
  });
}

const run = randomUUID().slice(0, 8);
const alice = await call('/api/auth/register', { email: `alice-${run}@demo.dev`, name: 'Alice', password: 'secret123' });
const bob = await call('/api/auth/register', { email: `bob-${run}@demo.dev`, name: 'Bob', password: 'secret123' });
const L = 100_000 * 100; // 1 lakh in paise
const { id } = await call(
  '/api/auctions',
  {
    title: `Smoke ${run}`,
    purse: 100 * L,
    minIncrement: 5 * L,
    lotDurationSecs: 5,
    bidExtensionSecs: 3,
    teamName: 'Alice XI',
    players: [
      { name: 'Player One', basePrice: 20 * L },
      { name: 'Player Two', basePrice: 50 * L },
    ],
  },
  alice.token,
);
await call(`/api/auctions/${id}/join`, { teamName: 'Bob XI' }, bob.token);
const log = [];
const wa = await connect(alice.token, id, 'alice', log);
const wb = await connect(bob.token, id, 'bob', log);
const waitFor = async (pred, ms = 30000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = log.find(pred);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 100));
  }
  return undefined;
};
await call(`/api/auctions/${id}/start`, {}, alice.token);
await waitFor((m) => m.type === 'lot_opened');
const snap = await call(`/api/auctions/${id}`, null, alice.token);
const lot = snap.lots.find((l) => l.status === 'open');
// Wait for the server-side "lot opens" gap (LOT_GAP_SECS), using server time.
await new Promise((r) => setTimeout(r, Math.max(0, lot.opensAt - snap.serverTime) + 300));
const t0 = Date.now();
const key = randomUUID();
wa.send(JSON.stringify({ type: 'bid', lotId: lot.id, amount: 20 * L, idempotencyKey: key }));
const seenByBob = await waitFor((m) => m.who === 'bob' && m.type === 'bid' && m.bid.idempotencyKey === key, 5000);
console.log('bob saw alice bid via broadcast:', !!seenByBob, seenByBob ? `${seenByBob.ts - t0}ms after send (server publish)` : '');
// Retry same key over REST => duplicate, not a second bid
const dup = await call(`/api/lots/${lot.id}/bids`, { amount: 20 * L, idempotencyKey: key }, alice.token);
console.log('retry is duplicate:', dup.duplicate === true);
// Too low
const low = await call(`/api/lots/${lot.id}/bids`, { amount: 21 * L, idempotencyKey: randomUUID() }, bob.token);
console.log('too low rejected:', low.reason, 'minNext', low.minNext / L, 'L');
const ok = await call(`/api/lots/${lot.id}/bids`, { amount: 25 * L, idempotencyKey: randomUUID() }, bob.token);
console.log('bob outbids:', ok.ok);
console.log('alice got outbid notification:', !!(await waitFor((m) => m.who === 'alice' && m.type === 'notify' && m.kind === 'outbid', 5000)));
console.log('waiting for lot to close (server timer)...');
const closed = await waitFor((m) => m.type === 'lot_closed');
console.log('lot closed:', closed?.lot.status, 'to team', closed?.lot.leadingTeamId, 'purses', closed?.purses);
console.log('next lot opened:', log.some((m) => m.type === 'lot_opened' && m.lot.id !== lot.id));
console.log('auction ended:', !!(await waitFor((m) => m.type === 'auction_ended', 40000)));
await new Promise((r) => setTimeout(r, 1500)); // let consumers catch up
const an = await call(`/api/auctions/${id}/analytics`, null, alice.token);
console.log('analytics:', { totalBids: an.totalBids, sold: an.sold, unsold: an.unsold, top: an.topSpenders });
const audit = await call(`/api/auctions/${id}/audit`, null, alice.token);
console.log('audit events:', audit.events.map((e) => e.type).reverse().join(','));
wa.close();
wb.close();
