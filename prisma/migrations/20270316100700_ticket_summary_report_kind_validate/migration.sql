-- v2.2-e: every existing row satisfies the superset checks of 20270316100500 and 20270316100600.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE report_runs VALIDATE CONSTRAINT report_runs_kind_check;
ALTER TABLE report_schedules VALIDATE CONSTRAINT report_schedules_kind_check;
COMMIT;
