-- v2.2-e: customer tickets, part 2 (behind CUSTOMER_TICKETS_ENABLED; the columns stay empty while it is off). Additive.
--
-- due_alert_sent_at  when the worker told someone the ticket is due soon; overdue_marked_at  when it marked it overdue.
-- Each once per due time: changing due_at clears both. The worker writes these two columns and nothing else of a ticket.
-- due_alert_at        when the "due soon" alert is made for a due date that is a whole day (09:00 that day in the workspace's
--   zone, set by the app with due_at); NULL: an hour before due_at.
-- customer_tickets_due_accounts() lists the workspaces with something to mark, for the worker's schedule (ids only).
-- Rollback: unset the switch; the columns can stay.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE tickets ADD COLUMN due_alert_sent_at timestamptz, ADD COLUMN overdue_marked_at timestamptz,
  ADD COLUMN due_alert_at timestamptz;

CREATE POLICY worker_due_marks ON tickets FOR UPDATE TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id()); -- additive-exception: one policy on a small table of the release before, empty while the switch is off
-- FORCE RLS applies to the owner of customer_tickets_due_accounts() too.
CREATE POLICY tickets_migration_owner ON tickets FOR SELECT TO CURRENT_USER USING (true); -- additive-exception: read only, for the function below
GRANT UPDATE (due_alert_sent_at, overdue_marked_at) ON tickets TO bodhinox_app, bodhinox_worker;
GRANT UPDATE (due_alert_at) ON tickets TO bodhinox_app;

CREATE FUNCTION customer_tickets_due_accounts()
RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT DISTINCT t.account_id FROM tickets t
  WHERE t.status IN ('open','pending') AND t.due_at <= now() + interval '24 hours' -- no alert is made earlier; keeps the scan on tickets_due_open_idx
    AND ((t.overdue_marked_at IS NULL AND t.due_at <= now())
      OR (t.due_alert_sent_at IS NULL AND COALESCE(t.due_alert_at, t.due_at - interval '60 minutes') <= now()))
  ORDER BY 1
  LIMIT 5000
$$;
REVOKE ALL ON FUNCTION customer_tickets_due_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_tickets_due_accounts() TO bodhinox_worker;

COMMIT;
