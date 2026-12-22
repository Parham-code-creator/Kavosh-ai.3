-- Expand quarantined legacy staging to include AI chats and files.
BEGIN;
ALTER TABLE kavosh_legacy_import_rows
  DROP CONSTRAINT IF EXISTS kavosh_legacy_import_rows_kind_check;
ALTER TABLE kavosh_legacy_import_rows
  ADD CONSTRAINT kavosh_legacy_import_rows_kind_check
  CHECK (kind IN ('user','receipt','activation','purchase','chat','file'));
CREATE INDEX IF NOT EXISTS kavosh_legacy_import_ai_review_idx
  ON kavosh_legacy_import_rows(kind,status,linked_user_id,imported_at DESC)
  WHERE kind IN ('chat','file');
COMMIT;
