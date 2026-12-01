-- Platform console: dashboard counts, the subscribers list and manual
-- subscription control.
--
-- crm_platform_overview(): workspace counts by subscription state, lifecycle,
--   sign-ups, trials and paid periods ending in 7 days, workspaces by plan and
--   connected WhatsApp numbers / Instagram accounts. Counts over accounts,
--   account_subscriptions, account_lifecycle, whatsapp_config and
--   instagram_accounts only (one row per workspace or channel); never messages
--   or contacts.
-- crm_platform_tenants(search, cursor, limit, state, plan): a new overload of
--   the console's workspace list with filters and more stored columns (link
--   name, owner name, trial end / paid-until, connected channels, last sign-in
--   from auth_sessions.created_at). The 3-argument version stays as it is, so
--   the previous release keeps working while this one rolls out or back.
-- crm_platform_tenant(account): same signature and shape, plus 'slug' and the
--   subscription's 'trial_ends_at' and 'plan_version'.
-- crm_platform_set_subscription(...): a platform admin sets a workspace's plan
--   (pinned to that plan's current version when the plan changes, as a
--   checkout does), status (the account_subscriptions CHECK values), trial end
--   and paid-until, optionally recording an offline payment (amount, currency,
--   date, reference) which requires status 'active' and a future paid-until.
--   Reason 3..500 characters. Validation, the write and both audit rows
--   (platform_audit_log and the workspace's audit_logs, action
--   'subscription.admin_changed', metadata before/after plus the offline
--   payment fields) happen in one call. Provider ids, the interval,
--   cancel_at_period_end and scheduled_plan are never written here. Serialised
--   with webhook jobs and the sweep by the same advisory lock key as
--   src/lib/billing/subscriptions.ts lockAccount ('billing:' || account id).
--   The tenant audit row is written here rather than through
--   crm_platform_audit so it can carry the before/after metadata; both rows
--   are inserted in this call, exactly as crm_platform_audit would.
-- crm_accounts_for_billing_sweep(): same signature, plus provider-less active
--   rows on a paid plan whose paid-until passed a day ago, so a manual
--   paid-until runs out into grace -> suspended like an unpaid renewal
--   (src/lib/billing/lifecycle.ts sweepTransition).
--
-- Every function is granted to bodhinox_platform only (the sweep list stays
-- worker-only). The owner policies these definers rely on exist already
-- (account_subscriptions read/insert/update, audit_logs insert,
-- platform_audit_log, the console read policies). Additive.
SET LOCAL lock_timeout = '5s';

-- The console's subscription state of one workspace: 'paid', 'trial',
-- 'past_due' (past_due or grace), 'billing_suspended', 'cancelled' (cancelled
-- or incomplete) or 'free' (no subscription row, or the free plan).
CREATE FUNCTION crm_platform_subscription_state(p_has_row boolean, p_status text, p_plan text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
  SELECT CASE WHEN NOT p_has_row THEN 'free'
    WHEN p_status = 'trialing' THEN 'trial'
    WHEN p_status IN ('past_due','grace') THEN 'past_due'
    WHEN p_status = 'suspended' THEN 'billing_suspended'
    WHEN p_status IN ('cancelled','incomplete') THEN 'cancelled'
    WHEN p_plan = 'free' THEN 'free'
    ELSE 'paid' END
$$;
REVOKE ALL ON FUNCTION crm_platform_subscription_state(boolean, text, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------
CREATE FUNCTION crm_platform_overview() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH w AS (
    SELECT a.created_at, s.status, s.trial_ends_at, s.current_period_end,
      crm_platform_subscription_state(s.account_id IS NOT NULL, s.status, s.plan_id) AS state,
      CASE WHEN s.account_id IS NULL THEN 'enterprise' WHEN s.status IN ('suspended','cancelled','incomplete') THEN 'free' ELSE s.plan_id END AS plan,
      COALESCE(l.status, 'active') AS lifecycle
    FROM accounts a
    LEFT JOIN account_subscriptions s ON s.account_id = a.id
    LEFT JOIN account_lifecycle l ON l.account_id = a.id)
  SELECT jsonb_build_object(
    'total', count(*),
    'states', jsonb_build_object(
      'paid', count(*) FILTER (WHERE w.state = 'paid'),
      'trial', count(*) FILTER (WHERE w.state = 'trial'),
      'past_due', count(*) FILTER (WHERE w.state = 'past_due'),
      'billing_suspended', count(*) FILTER (WHERE w.state = 'billing_suspended'),
      'cancelled', count(*) FILTER (WHERE w.state = 'cancelled'),
      'free', count(*) FILTER (WHERE w.state = 'free')),
    'admin_suspended', count(*) FILTER (WHERE w.lifecycle = 'admin_suspended'),
    'closing', count(*) FILTER (WHERE w.lifecycle = 'closing'),
    'signups_7d', count(*) FILTER (WHERE w.created_at > now() - interval '7 days'),
    'signups_30d', count(*) FILTER (WHERE w.created_at > now() - interval '30 days'),
    'trials_ending_7d', count(*) FILTER (WHERE w.status = 'trialing' AND w.trial_ends_at >= now() AND w.trial_ends_at < now() + interval '7 days'),
    'paid_ending_7d', count(*) FILTER (WHERE w.state = 'paid' AND w.current_period_end >= now() AND w.current_period_end < now() + interval '7 days'),
    'by_plan', (SELECT COALESCE(jsonb_object_agg(p.plan, p.n), '{}'::jsonb) FROM (SELECT w2.plan, count(*) AS n FROM w w2 GROUP BY w2.plan) p),
    'whatsapp_numbers', (SELECT count(*) FROM whatsapp_config c WHERE c.status = 'connected'),
    'instagram_accounts', (SELECT count(*) FROM instagram_accounts x WHERE x.status <> 'disconnected'))
  FROM w
$$;
REVOKE ALL ON FUNCTION crm_platform_overview() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_overview() TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- The subscribers list. p_state: a crm_platform_subscription_state value, or
-- 'admin_suspended' / 'closing' (the lifecycle); p_plan: the plan the
-- workspace resolves to. NULL = any. Newest first, cursor = created_at.
CREATE FUNCTION crm_platform_tenants(p_search text, p_cursor timestamptz, p_limit integer, p_state text, p_plan text)
RETURNS TABLE(account_id uuid, name text, slug text, created_at timestamptz, owner_name text, owner_email text, plan_id text,
  plan_version integer, subscription_status text, subscription_state text, trial_ends_at timestamptz, current_period_end timestamptz,
  has_provider_subscription boolean, lifecycle_status text, block_manual boolean, purge_after timestamptz,
  member_count bigint, whatsapp_numbers bigint, instagram_accounts bigint, last_sign_in_at timestamptz, usage jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT a.id, a.name, a.slug, a.created_at, u.full_name, u.email,
    CASE WHEN s.account_id IS NULL THEN 'enterprise' WHEN s.status IN ('suspended','cancelled','incomplete') THEN 'free' ELSE s.plan_id END,
    v.version, s.status, crm_platform_subscription_state(s.account_id IS NOT NULL, s.status, s.plan_id),
    s.trial_ends_at, s.current_period_end, COALESCE(s.provider_subscription_id IS NOT NULL, false),
    COALESCE(l.status, 'active'), COALESCE(l.block_manual, false), l.purge_after,
    (SELECT count(*) FROM account_memberships m WHERE m.account_id = a.id),
    (SELECT count(*) FROM whatsapp_config c WHERE c.account_id = a.id AND c.status = 'connected'),
    (SELECT count(*) FROM instagram_accounts x WHERE x.account_id = a.id AND x.status <> 'disconnected'),
    (SELECT max(se.created_at) FROM auth_sessions se WHERE se.account_id = a.id),
    (SELECT COALESCE(jsonb_object_agg(c.metric, c.value), '{}'::jsonb) FROM usage_counters c
      WHERE c.account_id = a.id AND c.period = to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM'))
  FROM accounts a
  LEFT JOIN auth_users u ON u.id = a.owner_user_id
  LEFT JOIN account_subscriptions s ON s.account_id = a.id
  LEFT JOIN plan_versions v ON v.id = s.plan_version_id
  LEFT JOIN account_lifecycle l ON l.account_id = a.id
  WHERE (p_cursor IS NULL OR a.created_at < p_cursor)
    AND (p_search IS NULL OR p_search = '' OR a.id::text = p_search
      OR a.name ILIKE '%' || replace(replace(replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%'
      OR a.slug ILIKE '%' || replace(replace(replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%'
      OR u.email ILIKE '%' || replace(replace(replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%')
    AND (p_state IS NULL
      OR (p_state IN ('admin_suspended','closing') AND COALESCE(l.status, 'active') = p_state)
      OR crm_platform_subscription_state(s.account_id IS NOT NULL, s.status, s.plan_id) = p_state)
    AND (p_plan IS NULL
      OR CASE WHEN s.account_id IS NULL THEN 'enterprise' WHEN s.status IN ('suspended','cancelled','incomplete') THEN 'free' ELSE s.plan_id END = p_plan)
  ORDER BY a.created_at DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)
$$;
REVOKE ALL ON FUNCTION crm_platform_tenants(text, timestamptz, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_tenants(text, timestamptz, integer, text, text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- Same signature and return type as 20261112100400; adds slug, trial_ends_at and plan_version.
CREATE OR REPLACE FUNCTION crm_platform_tenant(p_account uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT jsonb_build_object(
    'account_id', a.id, 'name', a.name, 'slug', a.slug, 'created_at', a.created_at, 'owner_email', u.email,
    'plan_id', CASE WHEN s.account_id IS NULL THEN 'enterprise' WHEN s.status IN ('suspended','cancelled','incomplete') THEN 'free' ELSE s.plan_id END,
    'plan_version', v.version,
    'subscription', CASE WHEN s.account_id IS NULL THEN NULL ELSE jsonb_build_object(
      'plan_id', s.plan_id, 'status', s.status, 'interval', s."interval", 'provider', s.provider,
      'has_provider_subscription', s.provider_subscription_id IS NOT NULL,
      'trial_ends_at', s.trial_ends_at, 'plan_version', v.version,
      'current_period_end', s.current_period_end, 'cancel_at_period_end', s.cancel_at_period_end,
      'scheduled_plan', s.scheduled_plan, 'grace_ends_at', s.grace_ends_at, 'suspended_at', s.suspended_at) END,
    'lifecycle', jsonb_build_object('status', COALESCE(l.status, 'active'), 'block_manual', COALESCE(l.block_manual, false),
      'suspended_at', l.suspended_at, 'suspend_reason', l.suspend_reason, 'suspended_by_email', l.suspended_by_email,
      'deletion_requested_at', l.deletion_requested_at, 'purge_after', l.purge_after),
    'members', (SELECT COALESCE(jsonb_object_agg(r.role, r.n), '{}'::jsonb)
      FROM (SELECT m.role, count(*) AS n FROM account_memberships m WHERE m.account_id = a.id GROUP BY m.role) r),
    'usage', (SELECT COALESCE(jsonb_object_agg(c.metric, c.value), '{}'::jsonb) FROM usage_counters c
      WHERE c.account_id = a.id AND c.period = to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM')),
    'open_reconciliation_items', (SELECT count(*) FROM billing_reconciliation_items i WHERE i.account_id = a.id AND i.status = 'open'),
    'support_grants', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', g.id, 'requested_by_email', g.requested_by_email,
        'status', CASE WHEN g.status = 'approved' AND g.expires_at <= now() THEN 'expired' ELSE g.status END,
        'requested_at', g.requested_at, 'expires_at', g.expires_at) ORDER BY g.requested_at DESC), '[]'::jsonb)
      FROM (SELECT * FROM support_grants g0 WHERE g0.account_id = a.id ORDER BY g0.requested_at DESC LIMIT 20) g))
  FROM accounts a
  LEFT JOIN auth_users u ON u.id = a.owner_user_id
  LEFT JOIN account_subscriptions s ON s.account_id = a.id
  LEFT JOIN plan_versions v ON v.id = s.plan_version_id
  LEFT JOIN account_lifecycle l ON l.account_id = a.id
  WHERE a.id = p_account
$$;
REVOKE ALL ON FUNCTION crm_platform_tenant(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_tenant(uuid) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- Manual subscription control. Raises (as the message, ERRCODE 22023):
--   reason_required              reason not 3..500 characters
--   invalid_subscription_status  not one of the account_subscriptions CHECK values
--   unknown_account / unknown_plan
--   invalid_subscription_dates   'trialing' without a trial end, or a trial end /
--                                paid-until that changes to a time not in (now, now + 10 years]
--   invalid_payment              an offline payment that is incomplete or out of range
--                                (amount 1..10^11 minor units, ISO currency, paid within the
--                                last year and not later than tomorrow, reference <= 200),
--                                or one without status 'active' and a future paid-until
-- Returns { changed, before, after }; nothing is written when nothing changes and no
-- payment is recorded. 'grace' starts a 7-day grace (GRACE_DAYS in
-- src/lib/billing/lifecycle.ts) unless the row is already in grace; 'suspended' keeps
-- an existing suspended_at.
CREATE FUNCTION crm_platform_set_subscription(p_account uuid, p_admin_email text, p_reason text, p_plan text, p_status text,
  p_trial_ends_at timestamptz, p_current_period_end timestamptz,
  p_payment_amount_minor bigint, p_payment_currency text, p_payment_paid_at timestamptz, p_payment_reference text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE cur account_subscriptions%ROWTYPE; had boolean; v_plan_version uuid; pin uuid; reason text := trim(p_reason);
  email text := lower(trim(p_admin_email)); payment boolean := p_payment_amount_minor IS NOT NULL;
  grace timestamptz; susp timestamptz; v_before jsonb; v_after jsonb; detail jsonb; audit_id uuid;
BEGIN
  IF reason IS NULL OR char_length(reason) < 3 OR char_length(reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF p_status IS NULL OR p_status NOT IN ('trialing','active','past_due','grace','suspended','cancelled','incomplete') THEN
    RAISE EXCEPTION 'invalid_subscription_status' USING ERRCODE = '22023';
  END IF;
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = p_account) THEN RAISE EXCEPTION 'unknown_account' USING ERRCODE = '22023'; END IF;
  SELECT v.id INTO v_plan_version FROM plans p JOIN plan_versions v ON v.plan_id = p.id AND v.version = p.current_version WHERE p.id = p_plan;
  IF v_plan_version IS NULL THEN RAISE EXCEPTION 'unknown_plan' USING ERRCODE = '22023'; END IF;

  PERFORM pg_advisory_xact_lock(hashtext('billing:' || p_account::text));
  SELECT * INTO cur FROM account_subscriptions WHERE account_id = p_account FOR UPDATE;
  had := FOUND;

  IF p_status = 'trialing' AND p_trial_ends_at IS NULL THEN RAISE EXCEPTION 'invalid_subscription_dates' USING ERRCODE = '22023'; END IF;
  IF (p_trial_ends_at IS DISTINCT FROM cur.trial_ends_at AND p_trial_ends_at IS NOT NULL
        AND (p_trial_ends_at <= now() OR p_trial_ends_at > now() + interval '10 years'))
     OR (p_current_period_end IS DISTINCT FROM cur.current_period_end AND p_current_period_end IS NOT NULL
        AND (p_current_period_end <= now() OR p_current_period_end > now() + interval '10 years')) THEN
    RAISE EXCEPTION 'invalid_subscription_dates' USING ERRCODE = '22023';
  END IF;
  IF payment THEN
    IF p_payment_amount_minor <= 0 OR p_payment_amount_minor > 100000000000
       OR p_payment_currency IS NULL OR p_payment_currency !~ '^[A-Z]{3}$'
       OR p_payment_paid_at IS NULL OR p_payment_paid_at > now() + interval '1 day' OR p_payment_paid_at < now() - interval '1 year'
       OR char_length(p_payment_reference) > 200
       OR p_status <> 'active' OR p_current_period_end IS NULL OR p_current_period_end <= now() THEN
      RAISE EXCEPTION 'invalid_payment' USING ERRCODE = '22023';
    END IF;
  ELSIF p_payment_currency IS NOT NULL OR p_payment_paid_at IS NOT NULL OR p_payment_reference IS NOT NULL THEN
    RAISE EXCEPTION 'invalid_payment' USING ERRCODE = '22023';
  END IF;

  IF had AND NOT payment AND cur.plan_id = p_plan AND cur.status = p_status
     AND cur.trial_ends_at IS NOT DISTINCT FROM p_trial_ends_at AND cur.current_period_end IS NOT DISTINCT FROM p_current_period_end THEN
    RETURN jsonb_build_object('changed', false);
  END IF;

  -- A new plan (or a row without a pin) is pinned to the plan's current version; the same plan keeps its pin.
  pin := CASE WHEN had AND cur.plan_id = p_plan AND cur.plan_version_id IS NOT NULL THEN cur.plan_version_id ELSE v_plan_version END;
  grace := CASE WHEN p_status = 'grace' THEN COALESCE(CASE WHEN cur.status = 'grace' THEN cur.grace_ends_at END, now() + interval '7 days') END;
  susp := CASE WHEN p_status = 'suspended' THEN COALESCE(CASE WHEN cur.status = 'suspended' THEN cur.suspended_at END, now()) END;
  IF had THEN
    UPDATE account_subscriptions SET plan_id = p_plan, status = p_status, trial_ends_at = p_trial_ends_at,
      current_period_end = p_current_period_end, grace_ends_at = grace, suspended_at = susp, plan_version_id = pin
    WHERE account_id = p_account;
  ELSE
    INSERT INTO account_subscriptions(account_id, plan_id, status, trial_ends_at, current_period_end, grace_ends_at, suspended_at, plan_version_id)
      VALUES (p_account, p_plan, p_status, p_trial_ends_at, p_current_period_end, grace, susp, pin);
  END IF;

  v_before := CASE WHEN had THEN jsonb_build_object('plan_id', cur.plan_id, 'status', cur.status,
    'trial_ends_at', cur.trial_ends_at, 'current_period_end', cur.current_period_end,
    'plan_version', (SELECT v.version FROM plan_versions v WHERE v.id = cur.plan_version_id)) END;
  v_after := jsonb_build_object('plan_id', p_plan, 'status', p_status, 'trial_ends_at', p_trial_ends_at,
    'current_period_end', p_current_period_end, 'plan_version', (SELECT v.version FROM plan_versions v WHERE v.id = pin));
  detail := jsonb_build_object('before', v_before, 'after', v_after,
    'has_provider_subscription', had AND cur.provider_subscription_id IS NOT NULL,
    'offline_payment', CASE WHEN payment THEN jsonb_build_object('amount_minor', p_payment_amount_minor, 'currency', p_payment_currency,
      'paid_at', p_payment_paid_at, 'reference', NULLIF(trim(p_payment_reference), '')) END);
  INSERT INTO platform_audit_log(admin_email, action, target_account_id, target_ref, reason, detail)
    VALUES (email, 'subscription.admin_changed', p_account, p_account::text, left(reason, 1000), detail)
    RETURNING id INTO audit_id;
  INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES (p_account, NULL, 'subscription.admin_changed', p_account::text,
      jsonb_build_object('platform_admin_email', email, 'platform_audit_id', audit_id) || detail);
  RETURN jsonb_build_object('changed', true, 'before', v_before, 'after', v_after);
END $$;
REVOKE ALL ON FUNCTION crm_platform_set_subscription(uuid, text, text, text, text, timestamptz, timestamptz, bigint, text, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_set_subscription(uuid, text, text, text, text, timestamptz, timestamptz, bigint, text, timestamptz, text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- Same signature, owner and grants as 20261102130000_billing; adds manual
-- paid-until expiry ('1 day' = RENEWAL_ALLOWANCE_MS in src/lib/billing/lifecycle.ts).
CREATE OR REPLACE FUNCTION crm_accounts_for_billing_sweep() RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT s.account_id FROM account_subscriptions s
  WHERE s.status IN ('trialing','past_due','grace','incomplete')
     OR s.cancel_at_period_end OR s.scheduled_plan IS NOT NULL
     OR (s.status = 'active' AND s.provider_subscription_id IS NOT NULL
         AND s.current_period_end < now() - interval '1 day')
     -- A paid-until set by a platform admin (no provider subscription) that ran out.
     OR (s.status = 'active' AND s.provider_subscription_id IS NULL AND s.plan_id <> 'free'
         AND s.current_period_end < now() - interval '1 day')
$$;
REVOKE ALL ON FUNCTION crm_accounts_for_billing_sweep() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_accounts_for_billing_sweep() TO bodhinox_worker;
