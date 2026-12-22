BEGIN;
CREATE TABLE IF NOT EXISTS kavosh_admin_config (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton = TRUE),
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  session_secret TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
COMMIT;
