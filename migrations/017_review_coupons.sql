BEGIN;

CREATE TABLE IF NOT EXISTS kavosh_review_coupons (
  code TEXT PRIMARY KEY,
  plan_id TEXT REFERENCES kavosh_plan_catalog(plan_id),
  duration_days INTEGER NOT NULL CHECK (duration_days BETWEEN 1 AND 365),
  max_redemptions INTEGER NOT NULL CHECK (max_redemptions > 0),
  redeemed_count INTEGER NOT NULL DEFAULT 0 CHECK (redeemed_count >= 0),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS kavosh_review_coupon_redemptions (
  code TEXT NOT NULL REFERENCES kavosh_review_coupons(code),
  user_id TEXT NOT NULL REFERENCES kavosh_users(id) ON DELETE CASCADE,
  entitlement_id TEXT NOT NULL REFERENCES kavosh_user_entitlements(id),
  redeemed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (code, user_id)
);

CREATE INDEX IF NOT EXISTS kavosh_review_coupon_redemptions_user_idx
  ON kavosh_review_coupon_redemptions(user_id, redeemed_at DESC);

-- Dedicated reviewer code: 100% off any paid subscription plan for 30 days, once per account, capped to 100 accounts.
-- A NULL plan_id means this coupon is valid for every active paid plan.
INSERT INTO kavosh_review_coupons(code, plan_id, duration_days, max_redemptions, active)
VALUES ('KAVOSH-ETAA-REVIEW-100', NULL, 30, 100, TRUE)
ON CONFLICT (code) DO NOTHING;

COMMIT;
