-- Durable, account-scoped social features.
BEGIN;
CREATE TABLE IF NOT EXISTS kavosh_social_messages (
  id TEXT PRIMARY KEY DEFAULT ('msg_' || gen_random_uuid()::text),
  sender_id TEXT NOT NULL REFERENCES kavosh_users(id) ON DELETE CASCADE,
  recipient_id TEXT REFERENCES kavosh_users(id) ON DELETE CASCADE,
  room_key TEXT,
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((recipient_id IS NULL AND room_key IS NOT NULL) OR (recipient_id IS NOT NULL AND room_key IS NULL))
);
CREATE INDEX IF NOT EXISTS kavosh_social_room_time_idx ON kavosh_social_messages(room_key,created_at DESC) WHERE recipient_id IS NULL;
CREATE INDEX IF NOT EXISTS kavosh_social_direct_time_idx ON kavosh_social_messages(sender_id,recipient_id,created_at DESC) WHERE recipient_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS kavosh_user_follows (
  follower_id TEXT NOT NULL REFERENCES kavosh_users(id) ON DELETE CASCADE,
  followed_id TEXT NOT NULL REFERENCES kavosh_users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(follower_id,followed_id),
  CHECK(follower_id<>followed_id)
);
CREATE INDEX IF NOT EXISTS kavosh_user_follows_target_idx ON kavosh_user_follows(followed_id,created_at DESC);
CREATE TABLE IF NOT EXISTS kavosh_rooms (
  room_key TEXT PRIMARY KEY CHECK(char_length(room_key) BETWEEN 1 AND 80),
  created_by TEXT NOT NULL REFERENCES kavosh_users(id) ON DELETE RESTRICT,
  board TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS kavosh_room_members (
  room_key TEXT NOT NULL REFERENCES kavosh_rooms(room_key) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES kavosh_users(id) ON DELETE CASCADE,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(room_key,user_id)
);
CREATE INDEX IF NOT EXISTS kavosh_room_members_presence_idx ON kavosh_room_members(room_key,last_seen_at DESC);
CREATE TABLE IF NOT EXISTS kavosh_room_posts (
  id TEXT PRIMARY KEY DEFAULT ('post_' || gen_random_uuid()::text),
  room_key TEXT NOT NULL REFERENCES kavosh_rooms(room_key) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES kavosh_users(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK(char_length(body) BETWEEN 1 AND 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kavosh_room_posts_time_idx ON kavosh_room_posts(room_key,created_at DESC);
CREATE TABLE IF NOT EXISTS kavosh_videos (
  id TEXT PRIMARY KEY DEFAULT ('vid_' || gen_random_uuid()::text),
  owner_id TEXT NOT NULL REFERENCES kavosh_users(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK(char_length(title) BETWEEN 1 AND 120),
  url TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ready' CHECK(status IN ('ready','pending-upload','processing','failed')),
  visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','private')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kavosh_videos_owner_time_idx ON kavosh_videos(owner_id,created_at DESC);
CREATE INDEX IF NOT EXISTS kavosh_videos_public_time_idx ON kavosh_videos(visibility,created_at DESC);
COMMIT;
