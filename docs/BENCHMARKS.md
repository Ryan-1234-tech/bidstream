# Benchmarks: hot-lot contention

> Fill this in with **your own measured numbers**. Nothing here is pre-filled. Interviewers will ask how you measured.

## Setup

* Machine: _CPU / RAM / OS_ · Topology: `docker compose` (3 gateways + Nginx + 1 worker, Postgres 16, Redis 7)
* Server env: `RATE_LIMIT_PER_SEC=20 RATE_LIMIT_BURST=20 DB_POOL_SIZE=20`
* Load: `k6 run -e VUS=<N> -e BIDDERS=40 -e BID_RATE=<R> -e HOLD=60 loadtest/hot-lot.js` (all bids on ONE lot)
* Correctness: `psql … -f loadtest/verify.sql` after every run (all checks must be 0)

## Results

| Engine | Sockets | Offered bids/s | Accepted bids/s | bid→broadcast p50 / p95 / p99 (ms) | Arbitration p99 (Grafana) | PG CPU | Lock waits | Dropped msgs | verify.sql |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| postgres | | | | | | | | | |
| optimistic | | | | | | | | | |
| redis | | | | | | | | | |

## What broke and how I fixed it

1. _Observation (e.g. p99 rises as offered load increases; `pg_stat_activity` shows `Lock:transactionid` waits on the hot row)._
2. _Fix tried and its effect._
3. _Trade-off: speed vs durability vs complexity._

Useful queries during a run:

```sql
SELECT wait_event_type, wait_event, count(*) FROM pg_stat_activity WHERE datname = 'bidstream' GROUP BY 1,2 ORDER BY 3 DESC;
SELECT count(*) FROM outbox WHERE NOT published;   -- relay lag
```
