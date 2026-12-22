-- Inbox read receipts for account-to-account direct messages.
ALTER TABLE kavosh_social_messages ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS kavosh_social_unread_idx ON kavosh_social_messages(recipient_id,sender_id,created_at DESC) WHERE recipient_id IS NOT NULL AND read_at IS NULL;
