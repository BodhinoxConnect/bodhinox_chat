-- V1 batch A follow-up: automation_failure_alerts only ever reads the current hour's row, so the worker
-- trims a flow's or automation's older rows when it records the first failure of a new hour
-- (src/lib/notifications/failure-alerts.ts). The worker_write policy (FOR ALL, own workspace) already
-- covers DELETE; this adds the grant. Rows of a deleted flow or automation stay (one row each) until the
-- workspace is deleted.
SET LOCAL lock_timeout = '5s';

GRANT DELETE ON automation_failure_alerts TO bodhinox_worker;
