-- Store only salted scrypt password hashes; legacy plaintext passwords are not imported.
ALTER TABLE kavosh_users
  ADD COLUMN IF NOT EXISTS password_hash TEXT;

CREATE INDEX IF NOT EXISTS kavosh_users_username_lower_idx
  ON kavosh_users (LOWER(username));
