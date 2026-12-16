-- v1.3-d: the summary of failed automations. Cadence lives in workspace_alert_settings.failure_summary (v1.3-a).
-- crm_accounts_for_failure_summary(): the workspaces that asked for a summary, their cadence and raw timezone setting
--   (validated in code), for the worker's scheduler only. Called only while AUTOMATION_FAILURE_SUMMARY_ENABLED is on.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270216100000_failure_summary_scheduler.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION crm_accounts_for_failure_summary() RETURNS TABLE(account_id uuid, cadence text, timezone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT w.account_id, w.failure_summary, s.timezone
  FROM workspace_alert_settings w LEFT JOIN workspace_inbox_settings s ON s.account_id = w.account_id
  WHERE w.failure_summary <> 'off'
$$;
REVOKE ALL ON FUNCTION crm_accounts_for_failure_summary() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_accounts_for_failure_summary() TO bodhinox_worker;

COMMIT;
