-- Backlog 70 b: validates the check 20270423100100 added NOT VALID (a lighter lock, so reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_pause_reason_check;
COMMIT;
