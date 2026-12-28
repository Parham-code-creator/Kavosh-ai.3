-- Durable, expiring admin notifications and expiry for published news.
ALTER TABLE kavosh_admin_news ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS kavosh_admin_news_active_idx ON kavosh_admin_news(expires_at, created_at DESC);

CREATE TABLE IF NOT EXISTS kavosh_notifications (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT REFERENCES kavosh_users(id) ON DELETE CASCADE,
  text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 500),
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS kavosh_notifications_active_user_idx
  ON kavosh_notifications(user_id, expires_at, created_at DESC);
