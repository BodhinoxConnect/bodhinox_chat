-- v1.4-m: the winner is a version of the same campaign (the three-column key refuses another campaign's). Versions go
-- only with their campaign, so both cascades agree. Validated in 20270223100100.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_ab_holdouts ADD CONSTRAINT broadcast_ab_holdouts_winner_fkey
  FOREIGN KEY (account_id, broadcast_id, winner_variant_id) REFERENCES broadcast_variants(account_id, broadcast_id, id)
  ON DELETE CASCADE NOT VALID;

COMMIT;
