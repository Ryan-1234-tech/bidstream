-- BidStream schema. Money is always BIGINT paise (₹1 = 100 paise). Never floats.

CREATE TABLE users (
  id            BIGSERIAL PRIMARY KEY,
  email         TEXT UNIQUE NOT NULL,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE auctions (
  id                 BIGSERIAL PRIMARY KEY,
  title              TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('scheduled','live','ended')),
  min_increment      BIGINT NOT NULL DEFAULT 500000 CHECK (min_increment > 0),  -- ₹5,000 in paise
  purse              BIGINT NOT NULL CHECK (purse > 0),                         -- starting budget per team
  lot_duration_secs  INT NOT NULL DEFAULT 20 CHECK (lot_duration_secs BETWEEN 5 AND 600),
  bid_extension_secs INT NOT NULL DEFAULT 10 CHECK (bid_extension_secs BETWEEN 1 AND 120),
  max_teams          INT NOT NULL DEFAULT 10 CHECK (max_teams BETWEEN 2 AND 50),
  starts_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by         BIGINT NOT NULL REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_auctions_created_by ON auctions (created_by);
CREATE INDEX idx_auctions_status ON auctions (status, created_at DESC);

CREATE TABLE teams (
  id              BIGSERIAL PRIMARY KEY,
  auction_id      BIGINT NOT NULL REFERENCES auctions(id),
  owner_id        BIGINT NOT NULL REFERENCES users(id),
  name            TEXT NOT NULL,
  purse_remaining BIGINT NOT NULL CHECK (purse_remaining >= 0),  -- DB enforces "no overspending"
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (auction_id, owner_id),
  UNIQUE (auction_id, name)
);
CREATE INDEX idx_teams_owner ON teams (owner_id);

CREATE TABLE lots (                         -- a player up for auction
  id              BIGSERIAL PRIMARY KEY,
  auction_id      BIGINT NOT NULL REFERENCES auctions(id),
  lot_order       INT NOT NULL,
  player_name     TEXT NOT NULL,
  role            TEXT,
  base_price      BIGINT NOT NULL CHECK (base_price > 0),
  current_price   BIGINT NOT NULL,
  leading_team_id BIGINT REFERENCES teams(id),
  status          TEXT NOT NULL CHECK (status IN ('pending','open','sold','unsold')),
  opens_at        TIMESTAMPTZ,
  ends_at         TIMESTAMPTZ,
  sold_price      BIGINT,
  closed_at       TIMESTAMPTZ,
  version         INT NOT NULL DEFAULT 0,     -- bumped on every accepted bid
  UNIQUE (auction_id, lot_order)
);
CREATE INDEX idx_lots_auction_status ON lots (auction_id, status);
CREATE INDEX idx_lots_open_ends ON lots (ends_at) WHERE status = 'open';
-- At most one player on the block per auction, enforced by the database.
CREATE UNIQUE INDEX uq_one_open_lot_per_auction ON lots (auction_id) WHERE status = 'open';

CREATE TABLE bids (
  id              BIGSERIAL PRIMARY KEY,
  lot_id          BIGINT NOT NULL REFERENCES lots(id),
  team_id         BIGINT NOT NULL REFERENCES teams(id),
  amount          BIGINT NOT NULL,
  lot_version     INT NOT NULL,
  idempotency_key UUID NOT NULL UNIQUE,      -- client retries can't create duplicate bids
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (lot_id, lot_version)               -- one accepted bid per lot version: no "two winners" possible
);
CREATE INDEX idx_bids_lot_time ON bids (lot_id, created_at DESC);

CREATE TABLE outbox (                        -- transactional outbox -> event stream
  id            BIGSERIAL PRIMARY KEY,
  topic         TEXT NOT NULL,
  partition_key TEXT NOT NULL,
  payload       JSONB NOT NULL,
  published     BOOLEAN NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_outbox_unpublished ON outbox (id) WHERE published = false;

CREATE TABLE audit_log (                     -- written by the audit consumer (idempotent on outbox id)
  id               BIGSERIAL PRIMARY KEY,
  source_outbox_id BIGINT NOT NULL UNIQUE,
  event_type       TEXT NOT NULL,
  auction_id       BIGINT,
  lot_id           BIGINT,
  payload          JSONB NOT NULL,
  recorded_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_auction ON audit_log (auction_id, id DESC);
