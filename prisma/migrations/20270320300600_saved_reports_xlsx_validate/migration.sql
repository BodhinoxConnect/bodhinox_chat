-- v3.0-e: validates the check of 20270320300500 without blocking writes.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE analytics_saved_reports VALIDATE CONSTRAINT analytics_saved_reports_format_check;
COMMIT;
