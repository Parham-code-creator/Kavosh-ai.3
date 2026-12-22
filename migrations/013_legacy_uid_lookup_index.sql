-- Legacy identifiers are not guaranteed unique in imported historical profiles.
-- Password login also checks username, so a non-unique lookup index is sufficient.
-- Drop the earlier unique form safely, then recreate it as a regular lookup index.
DROP INDEX IF EXISTS kavosh_users_legacy_uid_unique_idx;
CREATE INDEX IF NOT EXISTS kavosh_users_legacy_uid_lookup_idx
  ON kavosh_users ((UPPER(profile->>'legacyUid')))
  WHERE profile ? 'legacyUid';
