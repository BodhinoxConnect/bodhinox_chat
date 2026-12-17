-- v1.3-p: broadcasts.failed_tag_id points at a tag of the same workspace. Alone in its file: one
-- transaction must never hold locks on two parent tables.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_failed_tag_fkey FOREIGN KEY (account_id, failed_tag_id)
  REFERENCES tags(account_id, id) ON DELETE SET NULL (failed_tag_id) NOT VALID;

COMMIT;
