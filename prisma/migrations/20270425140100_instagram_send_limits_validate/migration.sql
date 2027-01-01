-- Validates the check added NOT VALID in 20270425140000, without blocking reads or writes.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_accounts VALIDATE CONSTRAINT instagram_accounts_sends_paused_reason_check;

COMMIT;
