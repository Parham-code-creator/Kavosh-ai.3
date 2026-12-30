-- Durable per-user wallet balances and immutable transaction ledger.
CREATE TABLE IF NOT EXISTS kavosh_wallet_accounts (
  user_id UUID PRIMARY KEY REFERENCES kavosh_users(id) ON DELETE CASCADE,
  balance_toman BIGINT NOT NULL DEFAULT 0 CHECK (balance_toman >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS kavosh_wallet_transactions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES kavosh_users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('credit','debit')),
  amount_toman BIGINT NOT NULL CHECK (amount_toman > 0),
  balance_after_toman BIGINT NOT NULL CHECK (balance_after_toman >= 0),
  source TEXT NOT NULL,
  reference_id TEXT UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS kavosh_wallet_transactions_user_created_idx
  ON kavosh_wallet_transactions(user_id, created_at DESC);
