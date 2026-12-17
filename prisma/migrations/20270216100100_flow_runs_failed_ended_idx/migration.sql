-- v1.3-d: the summary of failed automations counts a workspace's failed flow runs by when they ended.
--
-- Built CONCURRENTLY: the worker writes flow_runs continuously.
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
-- If a deploy is interrupted mid-build, drop the INVALID index (DROP INDEX CONCURRENTLY
-- flow_runs_account_failed_ended_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270216100100_flow_runs_failed_ended_idx) before re-running.
CREATE INDEX CONCURRENTLY flow_runs_account_failed_ended_idx ON flow_runs (account_id, ended_at) WHERE status = 'failed';
