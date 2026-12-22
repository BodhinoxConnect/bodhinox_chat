-- fix-d: validates the check of 20270308400000 without blocking writes.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_accounts VALIDATE CONSTRAINT instagram_accounts_auto_hide_hourly_limit_check;

COMMIT;
