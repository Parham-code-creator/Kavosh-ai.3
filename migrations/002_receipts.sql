-- User-owned receipt records. The original receipt payload remains JSONB for
-- compatibility while ownership and approval status are enforced by PostgreSQL.
CREATE TABLE IF NOT EXISTS kavosh_receipts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES kavosh_users(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kavosh_receipts_user_time_idx ON kavosh_receipts(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS kavosh_receipts_status_time_idx ON kavosh_receipts(status, created_at DESC);
