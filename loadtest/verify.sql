-- Post-load-test correctness checks. Every query should return 0 rows / 0.
--   psql "$DATABASE_URL" -f loadtest/verify.sql

\echo '1) Teams with negative purse (must be 0)'
SELECT count(*) AS negative_purses FROM teams WHERE purse_remaining < 0;

\echo '2) Lots sold more than once / sold without a winner (must be 0)'
SELECT count(*) AS bad_sold FROM lots WHERE status = 'sold' AND (leading_team_id IS NULL OR sold_price IS NULL);

\echo '3) Duplicate idempotency keys or duplicate lot versions (must be 0)'
SELECT (SELECT count(*) FROM (SELECT idempotency_key FROM bids GROUP BY 1 HAVING count(*) > 1) d) AS dup_keys,
       (SELECT count(*) FROM (SELECT lot_id, lot_version FROM bids GROUP BY 1,2 HAVING count(*) > 1) d) AS dup_versions;

\echo '4) Bids that did not beat the previous bid (must be 0)'
SELECT count(*) AS non_increasing FROM (
  SELECT amount, lag(amount) OVER (PARTITION BY lot_id ORDER BY lot_version) AS prev FROM bids
) x WHERE prev IS NOT NULL AND amount <= prev;

\echo '5) Lot price/leader disagrees with its highest bid (must be 0)'
SELECT count(*) AS mismatched FROM lots l
JOIN LATERAL (SELECT team_id, amount FROM bids b WHERE b.lot_id = l.id ORDER BY lot_version DESC LIMIT 1) top ON true
WHERE l.status IN ('open','sold') AND (l.current_price <> top.amount OR l.leading_team_id <> top.team_id);

\echo '6) Purse accounting: purse + spent must equal starting purse (must be 0)'
SELECT count(*) AS purse_mismatch FROM teams t JOIN auctions a ON a.id = t.auction_id
WHERE t.purse_remaining + COALESCE((SELECT sum(sold_price) FROM lots WHERE status='sold' AND leading_team_id = t.id), 0) <> a.purse;

\echo 'Totals'
SELECT count(*) AS total_bids, (SELECT count(*) FROM outbox WHERE NOT published) AS outbox_backlog FROM bids;
