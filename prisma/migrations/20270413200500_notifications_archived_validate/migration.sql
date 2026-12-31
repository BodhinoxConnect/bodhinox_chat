-- A03 (222): validates the check of 20270413200400 (reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE notifications VALIDATE CONSTRAINT notifications_archived_read_check;
COMMIT;
