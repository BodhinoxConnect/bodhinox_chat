BEGIN;
SET LOCAL lock_timeout = '5s';

-- Validate the checks 20270212500000_message_revoke added NOT VALID (both columns are new, so every existing row
-- has them NULL). VALIDATE takes a SHARE UPDATE EXCLUSIVE lock and does not block reads or writes.
ALTER TABLE messages VALIDATE CONSTRAINT messages_deleted_by_customer_check;
ALTER TABLE messages VALIDATE CONSTRAINT messages_deleted_in_phone_app_check;
COMMIT;
