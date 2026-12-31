-- A04 (218): pausing a scheduled reply, and repeating it (INBOX_SCHEDULE_TOOLS_ENABLED, off by default). Only this table is locked.
--
--   status 'paused'  pending <-> paused (its maker or an admin); paused -> cancelled, or skipped by the worker when the repeat ends.
--                    The worker claims only pending rows, so a paused message never goes out.
--   repeat_rule      'daily' | 'weekdays' (Monday to Friday) | 'weekly'. Each message of a repeat is a row of its own with its own
--                    send key; the next one is made in the transaction that ends this one, and always lies ahead.
--   repeat_until     the last day it may go out, in the workspace's time zone.
--   repeat_local_at  the day and time this row is meant for as the clock on the wall shows it. The next one is counted from here,
--                    so a time that does not exist on the day the clocks change never moves the ones after it.
--   series_id        the same for every row of one repeat.
--   skipped_in_row   messages of the repeat skipped one after the other, counted by the worker; the third ends it.
--
-- The new checks stand beside the old ones (dropped in 20270413224200, once these are validated), so the release that is still
-- running keeps working: it writes no paused row and no repeat. The 30 and 7 day limits do not hold for a repeat, whose rows are made
-- one at a time (seven days and an hour lie between two weekly ones when the clocks change); its last day bounds it.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413224000_scheduled_replies_repeat, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE scheduled_replies
  ADD COLUMN repeat_rule text,
  ADD COLUMN repeat_until date,
  ADD COLUMN repeat_local_at timestamp,
  ADD COLUMN series_id uuid,
  ADD COLUMN skipped_in_row smallint NOT NULL DEFAULT 0;
ALTER TABLE scheduled_replies ADD CONSTRAINT scheduled_replies_status_paused_check
  CHECK (status IN ('pending','paused','sending','sent','failed','unknown','cancelled','skipped')) NOT VALID;
ALTER TABLE scheduled_replies ADD CONSTRAINT scheduled_replies_ahead_check
  CHECK (repeat_rule IS NOT NULL OR (send_at <= created_at + interval '30 days'
    AND (channel <> 'instagram' OR send_at <= created_at + interval '7 days'))) NOT VALID;
-- 92 and 1: the limit of 90 days is the application's, on the workspace's own calendar.
ALTER TABLE scheduled_replies ADD CONSTRAINT scheduled_replies_repeat_check
  CHECK (CASE WHEN repeat_rule IS NULL THEN num_nonnulls(repeat_until, repeat_local_at, series_id) = 0 AND skipped_in_row = 0
    ELSE num_nonnulls(repeat_until, repeat_local_at, series_id) = 3 AND repeat_rule IN ('daily','weekdays','weekly')
      AND skipped_in_row BETWEEN 0 AND 3 AND repeat_local_at::date <= repeat_until
      AND (send_at AT TIME ZONE 'UTC')::date BETWEEN repeat_until - 92 AND repeat_until + 1 END) NOT VALID;

ALTER POLICY creator_update ON scheduled_replies
  USING (account_id = app_account_id() AND app_write_allowed('agent') AND status IN ('pending','paused')
    AND (created_by_user_id = app_user_id() OR app_write_allowed('admin')))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('agent') AND status IN ('pending','paused','cancelled')
    AND (created_by_user_id = app_user_id() OR app_write_allowed('admin')));
-- series_id is fixed once made, and skipped_in_row is the worker's alone.
GRANT INSERT (repeat_rule, repeat_until, repeat_local_at, series_id) ON scheduled_replies TO bodhinox_app;
GRANT UPDATE (repeat_rule, repeat_until, repeat_local_at) ON scheduled_replies TO bodhinox_app;

-- As in 20261117190100, plus: pausing and going on; a repeat's message that surely never left may still end as skipped; and what makes
-- up a repeat is fixed with the text and the time. A single message stays single.
CREATE OR REPLACE FUNCTION scheduled_replies_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'pending' AND NEW.status IN ('sending','cancelled','skipped','paused'))
    OR (OLD.status = 'paused' AND NEW.status IN ('pending','cancelled','skipped'))
    OR (OLD.status = 'sending' AND NEW.status IN ('sent','failed','unknown'))
    OR (OLD.status = 'sending' AND NEW.status = 'skipped' AND OLD.repeat_rule IS NOT NULL)
    OR (OLD.status = 'unknown' AND NEW.status IN ('sent','failed'))) THEN
    RAISE EXCEPTION 'scheduled_reply_status_transition' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status NOT IN ('pending','paused') AND (NEW.content IS DISTINCT FROM OLD.content OR NEW.send_at IS DISTINCT FROM OLD.send_at
       OR NEW.channel IS DISTINCT FROM OLD.channel OR NEW.conversation_id IS DISTINCT FROM OLD.conversation_id
       OR NEW.repeat_rule IS DISTINCT FROM OLD.repeat_rule OR NEW.repeat_until IS DISTINCT FROM OLD.repeat_until
       OR NEW.repeat_local_at IS DISTINCT FROM OLD.repeat_local_at) THEN
    RAISE EXCEPTION 'scheduled_reply_fixed' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.series_id IS DISTINCT FROM OLD.series_id THEN
    RAISE EXCEPTION 'scheduled_reply_series_fixed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION scheduled_replies_guard() FROM PUBLIC;

-- Repeats have their own list below, so a worker with the switch off queues nothing for one that waits.
CREATE OR REPLACE FUNCTION crm_due_scheduled_reply_accounts()
RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT DISTINCT s.account_id FROM scheduled_replies s
  WHERE s.status IN ('pending','sending') AND s.send_at <= now() AND s.repeat_rule IS NULL
  ORDER BY s.account_id
  LIMIT 5000
$$;
REVOKE ALL ON FUNCTION crm_due_scheduled_reply_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_due_scheduled_reply_accounts() TO bodhinox_worker;

-- Workspaces with a repeat that is due, or whose reason to stop does not wait for the next time: the chat is closed or in Spam, the
-- contact is blocked or opted out, or its maker is no longer in the team. The worker decides (scheduled-repeats.ts); ids only.
CREATE FUNCTION crm_due_scheduled_repeat_accounts()
RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT DISTINCT s.account_id FROM scheduled_replies s
  JOIN conversations c ON c.account_id = s.account_id AND c.id = s.conversation_id
  JOIN contacts ct ON ct.account_id = c.account_id AND ct.id = c.contact_id
  WHERE s.repeat_rule IS NOT NULL AND s.status IN ('pending','paused','sending')
    AND ((s.status IN ('pending','sending') AND s.send_at <= now())
      OR (s.status IN ('pending','paused') AND (c.status = 'closed' OR c.reopened_at > s.updated_at OR c.spam_at IS NOT NULL
        OR ct.blocked_at IS NOT NULL
        OR (CASE WHEN c.channel = 'instagram' THEN ct.instagram_opted_out_at ELSE ct.opted_out_at END) IS NOT NULL
        OR NOT EXISTS (SELECT 1 FROM account_memberships m WHERE m.account_id = s.account_id AND m.user_id = s.created_by_user_id
          AND m.role <> 'viewer'))))
  ORDER BY s.account_id
  LIMIT 5000
$$;
REVOKE ALL ON FUNCTION crm_due_scheduled_repeat_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_due_scheduled_repeat_accounts() TO bodhinox_worker;

COMMIT;
