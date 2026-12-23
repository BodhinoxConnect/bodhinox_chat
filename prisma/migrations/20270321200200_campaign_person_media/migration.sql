-- v3.1-a: one recipient's own picture or file for the template header, from a CSV column.
--   header_media_url         the public https link, fixed when the campaign is created and never replaced by another one
--   header_media_checked_at  when the worker checked it (type, size, public address); NULL = not checked yet
--   header_media_tries       how often that link was opened without an answer; the worker gives up on it after four
-- Nullable, or with a constant default: metadata only. The check is NOT VALID here (no scan of this large table under the lock) and
-- validated in 20270321200300. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_recipients
  ADD COLUMN header_media_url text,
  ADD COLUMN header_media_checked_at timestamptz,
  ADD COLUMN header_media_tries smallint NOT NULL DEFAULT 0,
  ADD CONSTRAINT broadcast_recipients_header_media_url_check CHECK (header_media_url IS NULL OR char_length(header_media_url) <= 2048) NOT VALID;

COMMIT;
