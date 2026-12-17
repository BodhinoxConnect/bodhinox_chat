-- v1.4-m: a hold-out belongs to a campaign of the same workspace and goes with it. Validated in 20270223100100.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_ab_holdouts ADD CONSTRAINT broadcast_ab_holdouts_broadcast_fkey
  FOREIGN KEY (account_id, broadcast_id) REFERENCES broadcasts(account_id, id) ON DELETE CASCADE NOT VALID;

COMMIT;
