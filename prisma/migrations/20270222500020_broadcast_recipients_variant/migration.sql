-- v1.4-l: the version each recipient of an A/B campaign gets, set once when the campaign is created and only read
-- afterwards (retry, pause and resume keep it). NULL for every campaign without a test.
-- The three-column key means a recipient can only point at a version of its own campaign. Versions go only with their
-- campaign, so both cascades agree. broadcast_recipients_status_idx (account_id, broadcast_id, status) covers it.
-- Validated in 20270222500100.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_recipients ADD COLUMN variant_id uuid;
ALTER TABLE broadcast_recipients ADD CONSTRAINT broadcast_recipients_variant_fkey
  FOREIGN KEY (account_id, broadcast_id, variant_id) REFERENCES broadcast_variants(account_id, broadcast_id, id)
  ON DELETE CASCADE NOT VALID;

COMMIT;
