-- v1.3-i: deal closing-date reminders (behind TASKS_ON_LEADS_ENABLED, and off for every pipeline until an admin picks a value).
-- pipelines.closing_reminder_days: how many days before a deal's expected close date its owner is reminded; NULL = never.
-- tasks.closing_date: on a deal_closing task, the close date it is for. Not due_at, which members may change: the unique
--   index in 20270218200200 is on this date, so moving the due day never makes a second task. Written by the worker only.
-- The worker may cancel such a task when its deal closed, moved to another date or was deleted, and then clears its
--   closing_date, which frees the unique key for a deal that is reopened or moved back.
-- crm_deal_closing_reminder_accounts(): the workspaces with a pipeline that reminds, and their raw timezone setting
--   (validated in code), for the worker's scheduler only.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270218200000_deal_closing_reminders.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE pipelines ADD COLUMN closing_reminder_days smallint;
ALTER TABLE pipelines ADD CONSTRAINT pipelines_closing_reminder_days_check
  CHECK (closing_reminder_days IS NULL OR closing_reminder_days BETWEEN 0 AND 30) NOT VALID;
ALTER TABLE tasks ADD COLUMN closing_date date;

GRANT UPDATE (status, updated_at, closing_date) ON tasks TO bodhinox_worker;

CREATE FUNCTION crm_deal_closing_reminder_accounts() RETURNS TABLE(account_id uuid, timezone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT DISTINCT p.account_id, s.timezone
  FROM pipelines p LEFT JOIN workspace_inbox_settings s ON s.account_id = p.account_id
  WHERE p.closing_reminder_days IS NOT NULL
$$;
REVOKE ALL ON FUNCTION crm_deal_closing_reminder_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_deal_closing_reminder_accounts() TO bodhinox_worker;

COMMIT;
