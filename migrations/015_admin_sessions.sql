-- Persist admin sessions so logout can revoke stolen tokens immediately.
CREATE TABLE IF NOT EXISTS kavosh_admin_sessions (
  token_hash TEXT PRIMARY KEY CHECK (char_length(token_hash)=64),
  username TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','admin')),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kavosh_admin_sessions_expiry_idx
  ON kavosh_admin_sessions(expires_at);
CREATE INDEX IF NOT EXISTS kavosh_admin_sessions_active_idx
  ON kavosh_admin_sessions(username,expires_at)
  WHERE revoked_at IS NULL;
