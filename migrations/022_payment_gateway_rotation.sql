-- Persist round-robin position across server restarts and concurrent requests.
CREATE TABLE IF NOT EXISTS kavosh_payment_gateway_rotation (
  rotation_key TEXT PRIMARY KEY,
  last_index INTEGER NOT NULL DEFAULT -1 CHECK (last_index >= -1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
