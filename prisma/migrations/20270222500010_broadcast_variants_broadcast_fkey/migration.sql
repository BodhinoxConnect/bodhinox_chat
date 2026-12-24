-- v1.4-l: a version belongs to a campaign of the same workspace and goes with it. Validated in 20270222500100.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_variants ADD CONSTRAINT broadcast_variants_broadcast_fkey
  FOREIGN KEY (account_id, broadcast_id) REFERENCES broadcasts(account_id, id) ON DELETE CASCADE NOT VALID;

COMMIT;
