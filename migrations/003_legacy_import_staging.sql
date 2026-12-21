-- Quarantine legacy JSON records before account ownership reconciliation.
-- No legacy identity, privilege, subscription or receipt is activated by this migration.
CREATE TABLE IF NOT EXISTS kavosh_legacy_import_rows (
  id UUID PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('user','receipt','activation','purchase')),
  source_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL UNIQUE,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','linked','ignored')),
  linked_user_id TEXT REFERENCES kavosh_users(id) ON DELETE SET NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS kavosh_legacy_import_kind_status_idx
  ON kavosh_legacy_import_rows(kind,status,imported_at);
