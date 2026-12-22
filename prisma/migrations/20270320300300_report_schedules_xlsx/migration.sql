-- v3.0-e: a report schedule may make Excel files. Superset; NOT VALID; validated in 20270320300400.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE report_schedules DROP CONSTRAINT report_schedules_format_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE report_schedules ADD CONSTRAINT report_schedules_format_check CHECK (format IN ('csv','pdf','xlsx')) NOT VALID;
COMMIT;
