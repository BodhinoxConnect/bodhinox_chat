-- v1.4-m: validates the keys added NOT VALID in 20270223100010 and 20270223100015 (the table is new).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_ab_holdouts VALIDATE CONSTRAINT broadcast_ab_holdouts_broadcast_fkey;
ALTER TABLE broadcast_ab_holdouts VALIDATE CONSTRAINT broadcast_ab_holdouts_winner_fkey;

COMMIT;
