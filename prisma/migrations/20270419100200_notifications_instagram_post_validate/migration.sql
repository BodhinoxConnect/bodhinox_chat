-- Validates the superset check 20270419100100_notifications_instagram_post added NOT VALID (one name is only added, so every
-- row fits). VALIDATE takes a SHARE UPDATE EXCLUSIVE lock and does not block reads or writes.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE notifications VALIDATE CONSTRAINT notifications_type_check;

COMMIT;
