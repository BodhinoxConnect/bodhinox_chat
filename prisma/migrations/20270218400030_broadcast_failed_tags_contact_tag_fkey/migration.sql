-- v1.3-p: a row goes with its contact_tags row. Alone in its file: one
-- transaction must never hold locks on two parent tables.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_failed_tags ADD CONSTRAINT broadcast_failed_tags_account_id_contact_tag_id_fkey
  FOREIGN KEY (account_id, contact_tag_id) REFERENCES contact_tags(account_id, id) ON DELETE CASCADE NOT VALID;

COMMIT;
