-- v1.3-i: deal closing-date reminders (behind TASKS_ON_LEADS_ENABLED, and off for every pipeline until an admin picks a value).
-- pipelines.closing_reminder_days: how many days before a deal's expected close date its owner is reminded; NULL = never.
-- crm_deal_closing_reminder_accounts(): the workspaces with a pipeline that reminds, or with an open deal_closing task
--   left to cancel after the last one was turned off, and their raw timezone setting (validated in code), for the
--   worker's scheduler only. tasks_deal_closing_open_idx (20270218500400) serves the second part.
-- tasks.closing_date comes in the next file: holding locks on two busy tables in one transaction could deadlock with
-- live traffic.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270218200000_deal_closing_reminders.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE pipelines ADD COLUMN closing_reminder_days smallint;
ALTER TABLE pipelines ADD CONSTRAINT pipelines_closing_reminder_days_check
  CHECK (closing_reminder_days IS NULL OR closing_reminder_days BETWEEN 0 AND 30) NOT VALID;

CREATE FUNCTION crm_deal_closing_reminder_accounts() RETURNS TABLE(account_id uuid, timezone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT a.account_id, s.timezone
  FROM (SELECT p.account_id FROM pipelines p WHERE p.closing_reminder_days IS NOT NULL
        UNION
        SELECT t.account_id FROM tasks t WHERE t.kind = 'deal_closing' AND t.status = 'open') a
  LEFT JOIN workspace_inbox_settings s ON s.account_id = a.account_id
$$;
REVOKE ALL ON FUNCTION crm_deal_closing_reminder_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_deal_closing_reminder_accounts() TO bodhinox_worker;

COMMIT;
