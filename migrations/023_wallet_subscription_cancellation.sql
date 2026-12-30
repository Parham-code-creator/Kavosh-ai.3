-- Wallet-funded subscriptions support atomic purchase and prorated cancellation refunds.
ALTER TABLE kavosh_user_entitlements
  ADD COLUMN IF NOT EXISTS amount_paid_toman BIGINT NOT NULL DEFAULT 0 CHECK (amount_paid_toman >= 0),
  ADD COLUMN IF NOT EXISTS duration_ms BIGINT NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS refunded_toman BIGINT NOT NULL DEFAULT 0 CHECK (refunded_toman >= 0),
  ADD COLUMN IF NOT EXISTS consumed_toman BIGINT NOT NULL DEFAULT 0 CHECK (consumed_toman >= 0);

CREATE INDEX IF NOT EXISTS kavosh_user_entitlements_wallet_active_idx
  ON kavosh_user_entitlements(user_id, starts_at DESC)
  WHERE status='active' AND source='wallet';
