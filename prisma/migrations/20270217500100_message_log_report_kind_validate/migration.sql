-- Every existing row satisfies the superset check added NOT VALID in 20270217500000.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE report_runs VALIDATE CONSTRAINT report_runs_kind_check;
COMMIT;
