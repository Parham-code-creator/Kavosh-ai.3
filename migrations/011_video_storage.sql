-- Persist bounded video binaries directly in PostgreSQL for small uploads.
ALTER TABLE kavosh_videos ADD COLUMN IF NOT EXISTS video_data BYTEA;
ALTER TABLE kavosh_videos ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'video/mp4';
ALTER TABLE kavosh_videos ADD COLUMN IF NOT EXISTS size_bytes BIGINT NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS kavosh_videos_status_time_idx ON kavosh_videos(status,created_at DESC);
