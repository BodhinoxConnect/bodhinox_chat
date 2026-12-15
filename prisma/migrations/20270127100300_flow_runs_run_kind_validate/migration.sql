-- P3 row 10a: validate flow_runs_run_kind_check (added NOT VALID by 20270127100200_flow_runs_run_kind).
-- VALIDATE CONSTRAINT holds SHARE UPDATE EXCLUSIVE, so the engine keeps writing runs during the scan.
-- Every existing row is 'chat' with no start key. Additive.
SET LOCAL lock_timeout = '5s';

ALTER TABLE flow_runs VALIDATE CONSTRAINT flow_runs_run_kind_check;
