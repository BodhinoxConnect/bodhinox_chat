-- v1.3-i: validates the check added NOT VALID in 20270218200000 (reads pipelines, writes do not wait).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE pipelines VALIDATE CONSTRAINT pipelines_closing_reminder_days_check;

COMMIT;
