-- v3.0-e: validates the checks of 20270320300100 without blocking writes.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE report_runs VALIDATE CONSTRAINT report_runs_format_check;
ALTER TABLE report_runs VALIDATE CONSTRAINT report_runs_object_key_check;
COMMIT;
