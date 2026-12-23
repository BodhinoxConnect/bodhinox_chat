-- v3.1-c: a label goes with its campaign. Alone in its file: one
-- transaction must never hold locks on two parent tables.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_labels ADD CONSTRAINT broadcast_labels_account_id_broadcast_id_fkey
  FOREIGN KEY (account_id, broadcast_id) REFERENCES broadcasts(account_id, id) ON DELETE CASCADE NOT VALID;

COMMIT;
