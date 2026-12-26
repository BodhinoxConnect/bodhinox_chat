-- Backlog 79: validates the checks 20270411020000 added NOT VALID (a lighter lock, so reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_waiting_reason_check;
ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_pause_reason_check;
COMMIT;
