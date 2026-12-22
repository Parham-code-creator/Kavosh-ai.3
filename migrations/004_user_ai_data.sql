-- Durable, account-scoped chat history and small user files.
CREATE TABLE IF NOT EXISTS kavosh_user_chats (
  user_id TEXT PRIMARY KEY REFERENCES kavosh_users(id) ON DELETE CASCADE,
  chats JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS kavosh_user_files (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES kavosh_users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'text/plain',
  content_text TEXT NOT NULL DEFAULT '',
  size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (size_bytes >= 0 AND size_bytes <= 2097152),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kavosh_user_files_owner_time_idx
  ON kavosh_user_files(user_id,created_at DESC);
