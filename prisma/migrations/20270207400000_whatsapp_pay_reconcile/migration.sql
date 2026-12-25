-- v2.1-b: the payment reconcile sweep also covers WhatsApp Pay requests. Additive.
--
-- crm_accounts_for_payment_reconcile() is re-created as a superset of
-- 20261107102500_commerce_wiring (its two SELECTs unchanged) plus workspaces
-- with a WhatsApp Pay request that may still be paid without its webhook:
-- claimed / sent / unknown in the last 30 days, and cancelled / expired in the
-- last day (a payment can race a cancel; timed on last_event_at, because the
-- sweep's reconcile stamp fires the updated_at trigger), sent requests whose
-- expiry is less than a day past (expiry may be up to 180 days out), never
-- requests under review (failure_code 'payment_review'). No new table, no check constraint
-- change. The owner SELECT policy is role-scoped to the migration role, like
-- the two policies on payment_links and customer_refunds (FORCE RLS applies to
-- the definer's owner too).
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION crm_accounts_for_payment_reconcile() RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT l.account_id FROM payment_links l
  WHERE l.status IN ('creating','unknown','created','partially_paid')
     OR (l.status='paid' AND l.updated_at > now() - interval '30 days')
  UNION
  SELECT r.account_id FROM customer_refunds r WHERE r.status IN ('requested','sending','pending','unknown')
  UNION
  SELECT w.account_id FROM whatsapp_pay_requests w
  WHERE w.failure_code IS DISTINCT FROM 'payment_review' AND (
        (w.status IN ('claimed','sent','unknown') AND w.created_at > now() - interval '30 days')
     OR (w.status='sent' AND w.expires_at >= now() - interval '1 day')
     OR (w.status IN ('cancelled','expired') AND COALESCE(w.last_event_at, w.sent_at, w.created_at) > now() - interval '1 day'))
$$;
REVOKE ALL ON FUNCTION crm_accounts_for_payment_reconcile() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_accounts_for_payment_reconcile() TO bodhinox_worker;

DO $$ BEGIN
  EXECUTE format('CREATE POLICY payments_reconcile_owner ON whatsapp_pay_requests FOR SELECT TO %I USING (true)', current_user); -- additive-exception: owner-only read policy, short lock bounded by lock_timeout
END $$;
