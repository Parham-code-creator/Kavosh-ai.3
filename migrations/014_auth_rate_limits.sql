-- Shared, privacy-preserving rate-limit counters for authentication endpoints.
CREATE TABLE IF NOT EXISTS kavosh_auth_rate_limits (
  bucket TEXT NOT NULL,
  key_hash CHAR(64) NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  reset_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (bucket, key_hash)
);
CREATE INDEX IF NOT EXISTS kavosh_auth_rate_limits_reset_idx
  ON kavosh_auth_rate_limits(reset_at);
