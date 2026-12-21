-- Kavosh AI3 Phase 1: normalized security and user-data foundation.
-- Safe to apply repeatedly. Existing snapshot data is intentionally not deleted.
BEGIN;

CREATE TABLE IF NOT EXISTS kavosh_users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE,
  eitaa_id TEXT UNIQUE,
  email TEXT UNIQUE,
  phone TEXT UNIQUE,
  display_name TEXT,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin','owner','teacher')),
  tier TEXT NOT NULL DEFAULT 'رایگان',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','deleted')),
  profile JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS kavosh_auth_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES kavosh_users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kavosh_auth_sessions_user_idx ON kavosh_auth_sessions(user_id);
CREATE INDEX IF NOT EXISTS kavosh_auth_sessions_expiry_idx ON kavosh_auth_sessions(expires_at);

CREATE TABLE IF NOT EXISTS kavosh_otp_challenges (
  id TEXT PRIMARY KEY,
  destination_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts SMALLINT NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kavosh_otp_destination_idx ON kavosh_otp_challenges(destination_hash, created_at DESC);

CREATE TABLE IF NOT EXISTS kavosh_user_memory (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES kavosh_users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kavosh_user_memory_user_time_idx ON kavosh_user_memory(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS kavosh_knowledge_documents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES kavosh_users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kavosh_knowledge_user_time_idx ON kavosh_knowledge_documents(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS kavosh_purchases (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES kavosh_users(id),
  plan_id TEXT NOT NULL,
  amount BIGINT NOT NULL CHECK (amount >= 0),
  currency TEXT NOT NULL DEFAULT 'IRR',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed','cancelled','refunded')),
  provider_reference TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kavosh_purchases_user_time_idx ON kavosh_purchases(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS kavosh_audit_log (
  id BIGSERIAL PRIMARY KEY,
  actor_user_id TEXT REFERENCES kavosh_users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  ip INET,
  user_agent TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kavosh_audit_actor_time_idx ON kavosh_audit_log(actor_user_id, created_at DESC);

COMMIT;
