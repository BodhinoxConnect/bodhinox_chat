-- Backlog 71: validates the checks 20270411030000 added NOT VALID (a lighter lock, so reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_reply_assign_to_check;
ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_reply_mode_check;
COMMIT;
