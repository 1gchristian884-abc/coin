CREATE TABLE IF NOT EXISTS users (
  id           BIGINT PRIMARY KEY,
  username     TEXT,
  multiplier   INT  NOT NULL DEFAULT 1,
  max_capacity INT  NOT NULL DEFAULT 600,
  automine     JSONB,
  balance      NUMERIC NOT NULL DEFAULT 0,
  last_block_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS balance NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_block_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS payments (
  charge_id  TEXT PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id),
  item_key   TEXT NOT NULL,
  stars      INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS referrals (
  referred_id BIGINT PRIMARY KEY REFERENCES users(id),
  referrer_id BIGINT NOT NULL REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS blocks (
  id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL, level INT NOT NULL, multiplier INT NOT NULL,
  server_id TEXT NOT NULL, reward NUMERIC NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_blocks_user_created_at ON blocks(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS balance_ledger (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  amount NUMERIC NOT NULL,
  reason TEXT NOT NULL,
  ref_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ledger_user_created_at ON balance_ledger(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS stats (
  id INT PRIMARY KEY, blocks_total BIGINT NOT NULL DEFAULT 0, mined_total NUMERIC NOT NULL DEFAULT 0);
INSERT INTO stats (id) VALUES (1) ON CONFLICT DO NOTHING;