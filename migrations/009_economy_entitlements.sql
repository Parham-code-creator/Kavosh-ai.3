-- Phase 5: server-owned plans, entitlements, usage ledger and shop orders.
CREATE TABLE IF NOT EXISTS kavosh_plan_catalog (
  plan_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  price BIGINT NOT NULL DEFAULT 0 CHECK (price >= 0),
  currency TEXT NOT NULL DEFAULT 'IRR',
  quotas JSONB NOT NULL DEFAULT '{}'::jsonb,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO kavosh_plan_catalog(plan_id,name,price,currency,quotas,sort_order) VALUES
 ('free','رایگان',0,'IRR','{"chat":30,"image":2,"file":5}',0),
 ('premium','پریمیوم',250000,'IRR','{"chat":300,"image":30,"file":50}',1),
 ('pro','پرو',500000,'IRR','{"chat":1500,"image":150,"file":250}',2)
ON CONFLICT(plan_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS kavosh_user_entitlements (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES kavosh_users(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES kavosh_plan_catalog(plan_id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','revoked')),
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  source TEXT NOT NULL DEFAULT 'admin',
  source_ref TEXT,
  granted_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kavosh_entitlements_user_active_idx
 ON kavosh_user_entitlements(user_id,status,expires_at DESC);

CREATE TABLE IF NOT EXISTS kavosh_usage_events (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES kavosh_users(id) ON DELETE CASCADE,
  metric TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK(quantity > 0),
  idempotency_key TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id,metric,idempotency_key)
);
CREATE INDEX IF NOT EXISTS kavosh_usage_user_metric_time_idx
 ON kavosh_usage_events(user_id,metric,created_at DESC);

CREATE TABLE IF NOT EXISTS kavosh_shop_items (
  item_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price BIGINT NOT NULL CHECK(price >= 0),
  currency TEXT NOT NULL DEFAULT 'IRR',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  stock INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO kavosh_shop_items(item_id,name,description,price,currency,active)
 VALUES ('s1','پکیج پیام اضافه','بستهٔ پیام بیشتر برای حساب کاوش',500000,'IRR',TRUE)
ON CONFLICT(item_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS kavosh_shop_orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES kavosh_users(id),
  item_id TEXT NOT NULL REFERENCES kavosh_shop_items(item_id),
  quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 20),
  unit_price BIGINT NOT NULL CHECK(unit_price >= 0),
  total_amount BIGINT NOT NULL CHECK(total_amount >= 0),
  currency TEXT NOT NULL DEFAULT 'IRR',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kavosh_shop_orders_user_time_idx ON kavosh_shop_orders(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS kavosh_shop_orders_status_time_idx ON kavosh_shop_orders(status,created_at DESC);
