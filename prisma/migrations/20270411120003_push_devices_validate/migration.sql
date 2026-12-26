-- Phone push, part 1: checks the two foreign keys of push_devices (added NOT VALID). Reads and writes go on meanwhile.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270411120003_push_devices_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE push_devices VALIDATE CONSTRAINT push_devices_member_fkey;
ALTER TABLE push_devices VALIDATE CONSTRAINT push_devices_session_fkey;
COMMIT;
