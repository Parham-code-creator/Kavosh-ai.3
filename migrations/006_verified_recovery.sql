-- Verified recovery metadata for user sessions.
BEGIN;
ALTER TABLE kavosh_auth_sessions
  ADD COLUMN IF NOT EXISTS auth_method TEXT NOT NULL DEFAULT 'password'
    CHECK (auth_method IN ('password','otp','eitaa')),
  ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS kavosh_auth_sessions_verified_idx
  ON kavosh_auth_sessions(user_id, verified_at DESC)
  WHERE revoked_at IS NULL;
COMMIT;
