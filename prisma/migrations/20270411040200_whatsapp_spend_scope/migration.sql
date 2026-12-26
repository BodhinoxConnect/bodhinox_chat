-- Backlog 321: a WhatsApp account can belong to more than one workspace over time, and Meta answers for the whole account. The spend report
-- counts only the workspace's own numbers from the first shared day on, so the worker must know that day.
--
-- whatsapp_spend_scope(waba), for the workspace the worker is working for:
--   shared_from  the first day another workspace may have used this account; empty: none did
--   held         for each own number that another workspace has or had: the day it was first added there, and, when it is there now, the
--                day since when
-- It names no other workspace and none of its numbers. Meta's days begin at the account's own midnight, which is not known here, so a
-- moment stands for the earliest (UTC-10) or the latest (UTC+13) day it can be: a day in between is never claimed.
--
-- The worker may delete from whatsapp_message_costs: a day that is read again is replaced, so a row Meta no longer reports cannot be
-- added to the new ones. It only does so while WHATSAPP_SPEND_REPORT_ENABLED is "true".
-- If this fails (lock timeout): prisma migrate resolve --rolled-back 20270411040200_whatsapp_spend_scope, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
GRANT DELETE ON whatsapp_message_costs TO bodhinox_worker;
-- FORCE RLS applies to the owner of the function too.
CREATE POLICY whatsapp_spend_scope_owner ON whatsapp_message_costs FOR SELECT TO CURRENT_USER USING (true); -- additive-exception: a policy for the function's owner only, a short lock with lock_timeout

CREATE FUNCTION whatsapp_spend_scope(p_waba text) RETURNS TABLE(shared_from date, held jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH mine AS (
    SELECT DISTINCT phone_number_id FROM whatsapp_config WHERE account_id = app_account_id() AND waba_id = p_waba AND phone_number_id <> ''
  ), elsewhere AS (
    SELECT o.account_id, o.phone_number_id, o.waba_id, coalesce(LEAST(o.created_at, o.connected_at), 'epoch') AS added,
      CASE WHEN NOT (o.status = 'disconnected' AND coalesce(o.access_token, '') = '') THEN o.connected_at END AS since
    FROM whatsapp_config o
    WHERE o.account_id <> app_account_id() AND (o.waba_id = p_waba OR o.phone_number_id IN (SELECT phone_number_id FROM mine))
  ), figures AS (
    SELECT a.id AS account_id, f.first_day, f.first_read FROM accounts a
    CROSS JOIN LATERAL (SELECT min(c.day) AS first_day, min(c.synced_at) AS first_read FROM whatsapp_message_costs c
      WHERE c.account_id = a.id AND c.waba_id = p_waba) f
    WHERE a.id <> app_account_id() AND f.first_day IS NOT NULL
  ), starts AS (
    SELECT ((added - interval '10 hours') AT TIME ZONE 'UTC')::date AS day FROM elsewhere
    -- A workspace without a number here any more: the day it came is not kept, its first figure is the earliest it can be.
    UNION ALL SELECT CASE WHEN EXISTS (SELECT 1 FROM elsewhere e WHERE e.account_id = f.account_id)
      THEN ((f.first_read - interval '10 hours') AT TIME ZONE 'UTC')::date ELSE f.first_day END FROM figures f
  )
  SELECT (SELECT min(day) FROM starts),
    (SELECT coalesce(jsonb_object_agg(h.phone_number_id, jsonb_build_object('first', h.first, 'since', h.since)), '{}'::jsonb) FROM (
      SELECT e.phone_number_id, ((min(e.added) - interval '10 hours') AT TIME ZONE 'UTC')::date AS first,
        ((max(e.since) + interval '13 hours') AT TIME ZONE 'UTC')::date AS since
      FROM elsewhere e WHERE e.phone_number_id IN (SELECT phone_number_id FROM mine) GROUP BY 1) h)
$$;
REVOKE ALL ON FUNCTION whatsapp_spend_scope(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION whatsapp_spend_scope(text) TO bodhinox_worker;
COMMIT;
