-- v1.3-d: the summary of failed automations counts a workspace's failed rule runs by when they started.
-- Not partial on purpose: a run is logged as 'failed' first and updated when it finishes, so an index on status
-- would be rewritten by every run.
--
-- Built CONCURRENTLY: the worker writes automation_logs continuously.
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
-- If a deploy is interrupted mid-build, drop the INVALID index (DROP INDEX CONCURRENTLY
-- automation_logs_account_created_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270216100200_automation_logs_account_created_idx) before re-running.
CREATE INDEX CONCURRENTLY automation_logs_account_created_idx ON automation_logs (account_id, created_at);
