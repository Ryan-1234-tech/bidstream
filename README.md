# 🔨 BidStream: real-time player auction platform

Users create an auction room, team owners join with a fixed purse, and players come up for bidding one by one.
Every bid is broadcast to everyone in the room within milliseconds, the countdown extends on every bid (anti-sniping),
and the system **never sells a player twice and never lets a team overspend**.

**Live demo:** https://bidstream-three.vercel.app · **API:** https://bidstream-api.onrender.com
(free tier: the API sleeps when idle, so the first request can take ~50 s to wake it up)

> Try it: create an account, create a room (sample players are pre-filled) and join with a team. Then open the room link in an
> incognito window, sign up as a second user, join with another team, start the auction and bid against yourself.

## Architecture

```
 React (Vercel) ──WebSocket/HTTPS──▶ Nginx / Render LB
                                        │
                     ┌──────────────────┼──────────────────┐
                WS Gateway 1       WS Gateway 2       WS Gateway 3      (Node.js · Fastify + ws · stateless)
                     └────────┬─────────┴─────────┬────────┘
                              ▼                   ▲
                        Bid service ──publish──▶ Redis Pub/Sub  auction:{id}:events  (fan-out to every gateway)
                              │                  Redis: lot cache, token-bucket rate limits, presence, Lua arbiter
                              ▼
                     PostgreSQL (source of truth)  ── outbox table (same transaction as the bid)
                              │
                              ▼  outbox relay (FOR UPDATE SKIP LOCKED)
                  Redis Stream "bid-events"  (Kafka-style consumer groups, partition key = lot_id)
                     ├─▶ analytics      (bids/sec, top spenders)
                     ├─▶ notifications  ("You were outbid!", "You won X", sent only to that team's sockets)
                     └─▶ audit          (append-only audit_log, idempotent on outbox id)
```

One binary, three roles (`ROLES=gateway,worker,consumers`). On Render's free tier one instance runs all of them;
`docker compose up` runs **3 gateways behind Nginx + 1 worker** plus Prometheus and Grafana.

| Layer | Tech |
| --- | --- |
| Frontend | React 18 + TypeScript + Vite, deployed on **Vercel** |
| API / WebSockets | Node.js 22, Fastify 5, `@fastify/websocket` (ws), deployed on **Render** |
| Data | PostgreSQL 16 (Render), Redis / Render Key Value |
| Events | Transactional outbox → Redis Streams consumer groups (drop-in replacement for Kafka at this scale) |
| Ops | Docker Compose, Nginx, Prometheus + Grafana, k6, GitHub Actions CI/CD |

## How a bid is made safe

All money is `BIGINT` paise. A bid is one transaction whose `WHERE` clause **is** the validation
([`server/src/bid/pgEngine.ts`](server/src/bid/pgEngine.ts)):

```sql
UPDATE lots l SET current_price = $amount, leading_team_id = t.id, version = l.version + 1,
       ends_at = GREATEST(l.ends_at, now() + make_interval(secs => a.bid_extension_secs))   -- anti-sniping
  FROM auctions a, teams t
 WHERE l.id = $lot AND a.id = l.auction_id AND a.status = 'live'
   AND t.auction_id = l.auction_id AND t.owner_id = $user
   AND l.status = 'open' AND l.opens_at <= now() AND l.ends_at > now()
   AND l.leading_team_id IS DISTINCT FROM t.id
   AND ((l.leading_team_id IS NULL AND $amount >= l.current_price) OR $amount >= l.current_price + a.min_increment)
   AND $amount <= t.purse_remaining
RETURNING ...;
-- then INSERT INTO bids (... idempotency_key) ON CONFLICT DO NOTHING; INSERT INTO outbox (...); COMMIT
```

Guarantees, each enforced by the database rather than application code:

| Invariant | Enforced by |
| --- | --- |
| Two simultaneous bids can't both win | Row lock + re-evaluated `WHERE`; `UNIQUE (lot_id, lot_version)` on bids |
| Retries never create duplicate bids | `idempotency_key UUID UNIQUE`; a retry returns the original result |
| No overspending | `$amount <= purse_remaining` at bid time, `CHECK (purse_remaining >= 0)` at settlement |
| One player on the block per auction | partial unique index `ON lots (auction_id) WHERE status = 'open'` |
| A lot is settled exactly once | lot closer uses `FOR UPDATE SKIP LOCKED`; sale + purse deduction + next lot in one transaction |
| Events are never lost or invented | transactional outbox, at-least-once relay, idempotent consumers |

The countdown lives on the server (`ends_at`); clients only display it, correcting for clock skew with ping/pong.

### Three interchangeable bid engines (`BID_ENGINE=postgres|optimistic|redis`)

| Engine | How | Trade-off |
| --- | --- | --- |
| `postgres` (default) | Conditional `UPDATE` (above) | Simple and durable. Every bid on a hot lot queues on one row lock |
| `optimistic` | Read, validate, `UPDATE … WHERE version = $seen`, retry | No lock waits, but under contention most attempts conflict and retry |
| `redis` | Lua script in Redis validates + updates atomically (~1 op), appends to a stream; a persister writes Postgres async | Fastest. Acknowledged bids can be lost if Redis dies before persistence (bounded by AOF fsync) |

All three pass the same concurrency test suite (300 concurrent bids on one lot → gap-free versions, strictly increasing
amounts, exactly one leader, no duplicates).

## Real-time fan-out

* Gateways are **stateless**: room membership is local; every room event goes through Redis Pub/Sub, so a bid accepted on
  gateway 2 reaches sockets on gateways 1 and 3. Each gateway subscribes only to rooms it currently serves.
* Every `bid` event carries the **full lot state + version**, so clients ignore stale/out-of-order events and recover from
  dropped ones.
* **Back-pressure:** if a socket's send buffer exceeds 512 KB, droppable events (bids, presence) are skipped for it; above
  4 MB it's disconnected and gets a fresh snapshot on reconnect.
* **Reconnects** use exponential backoff + jitter and receive a full snapshot immediately; pending bids are re-sent with
  the same idempotency key.
* **Presence** is eventually consistent (sorted set with TTL + heartbeats); bids are strongly consistent.
* **Rate limiting:** token bucket in a Redis Lua script (5 bids/s per user, shared across all gateways).

## Run locally

```bash
docker compose up --build          # API on :8080 (Nginx → 3 gateways), Grafana :3000, Prometheus :9090
cd web && npm install && VITE_API_URL=http://localhost:8080 npm run dev   # http://localhost:5173
```

Without Docker: run Postgres + Redis, then `cd server && npm install && npm run dev`.

Tests (need Postgres + Redis; see `server/vitest.config.ts` for URLs):

```bash
cd server && npm test                 # concurrency, idempotency, budget, anti-sniping, closer, outbox, rate limit
API_URL=http://localhost:8080 node scripts/smoke.mjs   # end-to-end over HTTP + WebSocket
```

## Load testing

```bash
# Raise the per-user limit so 40 bidders can offer >300 bids/s
RATE_LIMIT_PER_SEC=20 RATE_LIMIT_BURST=20 docker compose up --build
K6_AUTO_EXTENSION_RESOLUTION=false k6 run -e API=http://localhost:8080 -e VUS=3000 -e BIDDERS=40 -e BID_RATE=10 -e HOLD=60 loadtest/hot-lot.js
psql postgres://bid:bid@localhost:5432/bidstream -f loadtest/verify.sql   # correctness: all zeros
BID_ENGINE=redis RATE_LIMIT_PER_SEC=20 docker compose up --build           # then re-run to compare engines
```

Record results in [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md). Metrics: `bid_to_broadcast_ms`, `bid_ack_ms`,
`fanout_delay_ms`, accepted/rejected by reason, plus server-side histograms on the Grafana dashboard.

## CI/CD

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every push and PR:

1. **Server:** typecheck, build, integration tests against real Postgres + Redis service containers (all 3 engines), then
   an end-to-end smoke test against the built server.
2. **Web:** typecheck + production build.
3. **Docker:** image build + compose validation.
4. **Deploy (main only, after all checks pass):** Render auto-deploys the API once checks pass and Vercel deploys the
   frontend from `main`. Optional `RENDER_DEPLOY_HOOK_URL` / `VERCEL_DEPLOY_HOOK_URL` secrets and an `API_URL` variable
   add explicit hook triggers and a post-deploy health check.

## API

| Method | Path | |
| --- | --- | --- |
| POST | `/api/auth/register`, `/api/auth/login` | → `{ token, user }` (JWT) |
| GET/POST | `/api/auctions` | list / create (title, purse, minIncrement, lotDurationSecs, bidExtensionSecs, players[]) |
| GET | `/api/auctions/:id` | full snapshot |
| POST | `/api/auctions/:id/join`, `/api/auctions/:id/start` | join with a team / start (creator) |
| POST | `/api/lots/:id/bids` | `{ amount, idempotencyKey }`, same path as WebSocket bids |
| GET | `/api/auctions/:id/bids`, `/analytics`, `/audit` | history (read replica), analytics, audit log |
| WS | `/ws` | `hello` → `snapshot`; `bid` → `bid_result`; server pushes `bid`, `lot_opened`, `lot_closed`, `presence`, `notify`, … |
| GET | `/healthz`, `/metrics` | health, Prometheus metrics |

## Repository layout

```
server/   Fastify API + WebSocket gateway + workers + consumers (TypeScript)
  src/bid/          pgEngine, optimisticEngine, redisEngine (Lua), shared validation
  src/lots.ts       start / close / open-next / snapshot
  src/workers/      lot closer, outbox relay
  src/consumers/    analytics, notifications, audit (Redis Streams consumer groups)
  src/migrations/   SQL schema
  test/             integration tests
web/      React + Vite frontend
loadtest/ k6 hot-lot test + SQL correctness checks
deploy/   nginx, prometheus, grafana provisioning + dashboard
```
