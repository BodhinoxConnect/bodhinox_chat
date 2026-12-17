-- v1.3-p: a row goes with its campaign. Alone in its file: one
-- transaction must never hold locks on two parent tables.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_failed_tags ADD CONSTRAINT broadcast_failed_tags_account_id_broadcast_id_fkey
  FOREIGN KEY (account_id, broadcast_id) REFERENCES broadcasts(account_id, id) ON DELETE CASCADE NOT VALID;

COMMIT;
