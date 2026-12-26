-- v3.0-e: validates the check of 20270320300300 without blocking writes.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE report_schedules VALIDATE CONSTRAINT report_schedules_format_check;
COMMIT;
