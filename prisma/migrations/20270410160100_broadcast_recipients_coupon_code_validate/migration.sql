-- Backlog 341: validates the check 20270410160000 added NOT VALID (a lighter lock, so reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcast_recipients VALIDATE CONSTRAINT broadcast_recipients_coupon_code_check;
COMMIT;
