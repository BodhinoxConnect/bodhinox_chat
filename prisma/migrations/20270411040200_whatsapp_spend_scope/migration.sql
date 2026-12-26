-- Backlog 321: two workspaces can use one WhatsApp account, and Meta's answer covers the whole account.
--
-- whatsapp_spend_scope(waba) tells the worker, for the workspace it is working for:
--   shared          another workspace has, or had, a number or figures on this account
--   held_elsewhere  which of this workspace's own numbers another workspace also has, or had
-- It names no other workspace and none of its numbers.
--
-- The worker may now delete from whatsapp_message_costs: a day that is read again is replaced, so a row Meta no longer reports
-- cannot be added to the new ones. It only does so while WHATSAPP_SPEND_REPORT_ENABLED is "true".
-- If this fails (lock timeout): prisma migrate resolve --rolled-back 20270411040200_whatsapp_spend_scope, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
GRANT DELETE ON whatsapp_message_costs TO bodhinox_worker;
-- FORCE RLS applies to the owner of the function too.
CREATE POLICY whatsapp_spend_scope_owner ON whatsapp_message_costs FOR SELECT TO CURRENT_USER USING (true); -- additive-exception: a policy for the function's owner only, a short lock with lock_timeout

CREATE FUNCTION whatsapp_spend_scope(p_waba text) RETURNS TABLE(shared boolean, held_elsewhere text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH held AS (
    SELECT DISTINCT m.phone_number_id FROM whatsapp_config m
    WHERE m.account_id = app_account_id() AND m.waba_id = p_waba AND m.phone_number_id <> ''
      AND EXISTS (SELECT 1 FROM whatsapp_config o WHERE o.phone_number_id = m.phone_number_id AND o.account_id <> m.account_id)
  )
  SELECT EXISTS (SELECT 1 FROM held)
      OR EXISTS (SELECT 1 FROM whatsapp_config o WHERE o.waba_id = p_waba AND o.account_id <> app_account_id())
      OR EXISTS (SELECT 1 FROM accounts a WHERE a.id <> app_account_id()
        AND EXISTS (SELECT 1 FROM whatsapp_message_costs c WHERE c.account_id = a.id AND c.waba_id = p_waba)),
    ARRAY(SELECT phone_number_id FROM held)
$$;
REVOKE ALL ON FUNCTION whatsapp_spend_scope(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION whatsapp_spend_scope(text) TO bodhinox_worker;
COMMIT;
