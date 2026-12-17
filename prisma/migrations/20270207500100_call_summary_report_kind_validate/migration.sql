SET LOCAL lock_timeout = '5s';
-- Every existing row satisfies the superset checks added NOT VALID in 20270207500000.
ALTER TABLE report_runs VALIDATE CONSTRAINT report_runs_kind_check;
ALTER TABLE report_schedules VALIDATE CONSTRAINT report_schedules_kind_check;
