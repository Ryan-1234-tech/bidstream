// k6 load test: thousands of WebSocket clients watching ONE hot lot while bidders hammer it.
//
//   k6 run -e API=http://localhost:8080 -e VUS=2000 -e BIDDERS=40 -e BID_RATE=8 -e HOLD=60 loadtest/hot-lot.js
//
// Start the server with a higher per-user rate limit for this test, e.g. RATE_LIMIT_PER_SEC=20,
// otherwise the 5 bids/sec/user limit caps BIDDERS * 5 bids/sec.
// Target offered load = BIDDERS * BID_RATE bids/sec (bidders skip when already leading).
//
// Metrics:
//   bid_to_broadcast_ms : client sends bid -> same client receives the fanned-out "bid" event
//   bid_ack_ms          : client sends bid -> bid_result
//   fanout_delay_ms     : server publish timestamp -> receipt at each watcher (same host clocks only)
//   bids_accepted / bids_rejected{reason}
import http from 'k6/http';
import { WebSocket } from 'k6/experimental/websockets';
import { Counter, Trend } from 'k6/metrics';
import { check, sleep } from 'k6';

const API = __ENV.API || 'http://localhost:8080';
const WS = API.replace(/^http/, 'ws') + '/ws';
const VUS = Number(__ENV.VUS || 500);
const BIDDERS = Math.min(Number(__ENV.BIDDERS || 40), 50);
const BID_RATE = Number(__ENV.BID_RATE || 8); // per bidder per second
const HOLD = Number(__ENV.HOLD || 60); // seconds each socket stays connected

export const options = {
  scenarios: {
    room: { executor: 'per-vu-iterations', vus: VUS, iterations: 1, maxDuration: `${HOLD + 60}s` },
  },
  setupTimeout: '180s',
  thresholds: {
    bid_to_broadcast_ms: ['p(95)<200'],
    checks: ['rate>0.99'],
  },
};

const bidToBroadcast = new Trend('bid_to_broadcast_ms', true);
const bidAck = new Trend('bid_ack_ms', true);
const fanout = new Trend('fanout_delay_ms', true);
const accepted = new Counter('bids_accepted');
const rejected = new Counter('bids_rejected');
const eventsReceived = new Counter('ws_events_received');

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function post(path, body, token) {
  const r = http.post(API + path, JSON.stringify(body), {
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  if (r.status >= 300) throw new Error(`${path} -> ${r.status} ${r.body}`);
  return r.json();
}

export function setup() {
  const run = Date.now().toString(36);
  const reg = (n) => post('/api/auth/register', { email: `lt-${run}-${n}@load.test`, name: `LT ${n}`, password: 'loadtest1' }).token;
  const host = reg('host');
  const { id } = post(
    '/api/auctions',
    {
      title: `Load test ${run}`,
      purse: 1e13,
      minIncrement: 100,
      lotDurationSecs: Math.min(600, HOLD + 60),
      bidExtensionSecs: 10,
      maxTeams: 50,
      players: [{ name: 'Hot Lot', basePrice: 100 }],
    },
    host,
  );
  const bidders = [];
  for (let i = 0; i < BIDDERS; i++) {
    const t = reg(`b${i}`);
    post(`/api/auctions/${id}/join`, { teamName: `Team ${i}` }, t);
    bidders.push(t);
  }
  post(`/api/auctions/${id}/start`, {}, host);
  sleep(Number(__ENV.LOT_GAP || 5));
  return { auctionId: id, host, bidders };
}

export default function (data) {
  const isBidder = __VU <= BIDDERS;
  const token = isBidder ? data.bidders[__VU - 1] : data.host;
  const ws = new WebSocket(WS);
  const sent = {};
  let lot = null;
  let myTeam = null;
  let interval = null;

  ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', token, auctionId: data.auctionId }));
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    eventsReceived.add(1);
    if (m.type === 'snapshot') {
      check(m, { 'got snapshot': (x) => !!x.auction });
      myTeam = m.myTeamId;
      lot = m.lots.find((l) => l.status === 'open');
      if (isBidder && !interval) {
        interval = setInterval(() => {
          if (!lot || lot.leadingTeamId === myTeam) return;
          const amount = lot.leadingTeamId == null ? lot.currentPrice : lot.currentPrice + 100;
          const key = uuid();
          sent[key] = Date.now();
          ws.send(JSON.stringify({ type: 'bid', lotId: lot.id, amount, idempotencyKey: key }));
        }, 1000 / BID_RATE);
      }
    } else if (m.type === 'bid') {
      const now = Date.now();
      fanout.add(Math.max(0, now - m.ts));
      if (!lot || m.lot.version > lot.version) lot = m.lot;
      const t0 = sent[m.bid.idempotencyKey];
      if (t0) {
        bidToBroadcast.add(now - t0);
        delete sent[m.bid.idempotencyKey];
      }
    } else if (m.type === 'bid_result') {
      const t0 = sent[m.idempotencyKey];
      if (t0) bidAck.add(Date.now() - t0);
      if (m.ok) accepted.add(1);
      else {
        rejected.add(1, { reason: m.reason });
        delete sent[m.idempotencyKey];
      }
    }
  };
  ws.onerror = (e) => console.error('ws error', e.error);

  setTimeout(() => {
    if (interval) clearInterval(interval);
    ws.close();
  }, HOLD * 1000);
}
