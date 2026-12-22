-- Validate the check 20270313100000_auto_assign_method added NOT VALID (its column is new, so every existing row has
-- the default). VALIDATE takes a SHARE UPDATE EXCLUSIVE lock and does not block reads or writes. If it fails:
-- prisma migrate resolve --rolled-back 20270313100100_auto_assign_method_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_inbox_settings VALIDATE CONSTRAINT workspace_inbox_settings_auto_assign_method_check;

COMMIT;
