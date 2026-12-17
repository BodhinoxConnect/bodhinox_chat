-- v1.3-i: lists the workspaces that still have an open deal_closing task (crm_deal_closing_reminder_accounts).
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block, and it does not block task writes.
-- If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index;
-- drop it (DROP INDEX CONCURRENTLY tasks_deal_closing_open_idx) and mark
-- the migration rolled back (prisma migrate resolve --rolled-back
-- 20270218500400_tasks_deal_closing_open_idx) before re-running. Additive.
CREATE INDEX CONCURRENTLY tasks_deal_closing_open_idx
  ON tasks (account_id)
  WHERE kind = 'deal_closing' AND status = 'open';
