-- Platform console durability (docs/platform-console.md; audit fix batch 2).
--
-- Each function below starts from its most recent definition (named per function) and keeps all of
-- its earlier behaviour; only the changes listed here are new.
--
-- 1. The downgrade clean-up is queued, never run in the HTTP request. crm_platform_set_subscription,
--    crm_platform_set_entitlement_overrides, crm_platform_move_plan_subscribers and
--    crm_platform_publish_plan_version insert the existing 'billing.enforce_plan_limits' job
--    (src/lib/jobs/handlers.ts: enforcePlanLimits, which archives what no longer fits, restores
--    archived items while there is room, never deletes, and takes a per-workspace advisory lock, so
--    a repeated or concurrent job is safe) in the same transaction as the change:
--      set_subscription   when the plan whose limits apply switches (lifecycle.ts switchesPlanLimits:
--                         never for a first subscription row or to 'suspended');
--      overrides          when the override's live limits change (at once), and at expires_at + 5 s
--                         when the new set has limits and an end date (the lapse moves the workspace
--                         back to its plan's limits: archived beyond them, restored within them);
--      move subscribers   one job per moved workspace whose status grants the plan;
--      publish            when a saved-item limit (segments, lists, active_flows, active_automations:
--                         the archivable kinds) is tightened, one job per workspace that takes the live
--                         row at once (crm_platform_plan_audience), billing-suspended ones excepted.
--    An immediate job is not added while one for the workspace is still pending (it reads the terms
--    when it runs). Each result says 'archive_queued'.
-- 2. crm_platform_set_subscription (new 12-argument overload, p_acknowledge_provider):
--      provider_subscription_live  a plan or status change of a workspace with a provider
--                                  subscription without the acknowledgement (recorded in the audit
--                                  detail as acknowledged_provider_subscription);
--      paid_until_required         an 'active' row on a plan other than free/enterprise without a
--                                  provider subscription and without a paid-until date;
--      a repeated identical offline payment (same workspace, amount, currency, paid_at, reference)
--      writes nothing and returns the first result ('duplicate': true).
--    The 11-argument version now calls it without the acknowledgement.
-- 3. Lossless keyset pages: new overloads crm_platform_audit_list(account, cursor_at, cursor_id, limit)
--    and crm_platform_tenants(search, cursor_at, cursor_id, limit, state, plan), ordered by
--    (created_at, id) and returning cursor_at at microsecond precision. The older overloads stay as
--    they are, so the previous release keeps working while this one rolls out.
-- 4. Staff changes: new overloads crm_platform_staff_set_role / _remove with p_actor_is_owner and
--    p_env_owner (computed by the server from PLATFORM_ADMIN_EMAILS, never from a request). Inside
--    the advisory lock the actor must still be an env owner or an active super_admin staff member
--    ('platform_forbidden'), and the last super_admin cannot be demoted or removed while there is no
--    env owner ('staff_last_super_admin'). The older overloads call these as a non-owner.
-- 5. Reasons (10..500 characters, recorded in the audit row; 'reason_required'): new overloads
--    crm_platform_demo_create(email, owner, reason) and crm_platform_demo_reset(email, reason) (the
--    older ones now refuse with 'reason_required'), and crm_platform_billing_refetch (same signature).
-- 6. crm_platform_tenant_activity: "today" is the workspace's time zone
--    (workspace_inbox_settings.timezone, India time when unset or unknown), as the analytics rollup
--    (src/lib/analytics/range.ts workspaceTimezone).
--
-- Every new function is SECURITY DEFINER with a pinned search_path, revoked from PUBLIC and
-- executable by bodhinox_platform only; the job helper is granted to nobody. Additive.
SET LOCAL lock_timeout = '5s';

-- FORCE RLS binds the definer too: an owner read policy on workspace_inbox_settings, created only
-- where the migration owner has none (a superuser or BYPASSRLS owner needs none).
DO $$ BEGIN -- additive-exception: read-only owner policy for the platform console definers, as in 20261228000000_platform_console_data; skipped for a superuser owner
  IF (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'workspace_inbox_settings'
      AND current_user::name = ANY(p.roles) AND p.cmd IN ('SELECT','ALL')) THEN
    EXECUTE format('CREATE POLICY platform_owner_read ON workspace_inbox_settings FOR SELECT TO %I USING (true)', current_user);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Queues the downgrade clean-up for one workspace. p_dedupe NULL: skipped while a pending job for
-- the workspace runs no later than p_run_at. Not granted to anyone: the definers above run it as owner.
CREATE FUNCTION crm_platform_queue_plan_limits(p_account uuid, p_run_at timestamptz, p_dedupe text) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path=public,pg_temp AS $$
BEGIN
  IF p_dedupe IS NULL AND EXISTS (SELECT 1 FROM jobs j WHERE j.type = 'billing.enforce_plan_limits' AND j.tenant_id = p_account
      AND j.status = 'pending' AND j.run_at <= p_run_at) THEN
    RETURN;
  END IF;
  INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts)
    VALUES ('billing.enforce_plan_limits', p_account, '{}'::jsonb, p_dedupe, p_run_at, 5)
    ON CONFLICT (dedupe_key) DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION crm_platform_queue_plan_limits(uuid, timestamptz, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- From 20261209000000_platform_overview_subscriptions, plus items 1 and 2 above.
CREATE FUNCTION crm_platform_set_subscription(p_account uuid, p_admin_email text, p_reason text, p_plan text, p_status text,
  p_trial_ends_at timestamptz, p_current_period_end timestamptz,
  p_payment_amount_minor bigint, p_payment_currency text, p_payment_paid_at timestamptz, p_payment_reference text,
  p_acknowledge_provider boolean)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE cur account_subscriptions%ROWTYPE; had boolean; v_plan_version uuid; pin uuid; reason text := trim(p_reason);
  email text := lower(trim(p_admin_email)); payment boolean := p_payment_amount_minor IS NOT NULL;
  grace timestamptz; susp timestamptz; v_before jsonb; v_after jsonb; detail jsonb; audit_id uuid;
  live boolean; ack boolean := COALESCE(p_acknowledge_provider, false); dup jsonb; was_enforced text; now_enforced text;
  queued boolean := false;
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
  live := had AND cur.provider_subscription_id IS NOT NULL;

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

  -- The same offline payment recorded again (a double click, a retried request): the first result, nothing written.
  IF payment THEN
    SELECT p.detail INTO dup FROM platform_audit_log p
    WHERE p.target_account_id = p_account AND p.action = 'subscription.admin_changed'
      AND jsonb_typeof(p.detail -> 'offline_payment') = 'object'
      AND p.detail -> 'offline_payment' ->> 'amount_minor' = p_payment_amount_minor::text
      AND p.detail -> 'offline_payment' ->> 'currency' = p_payment_currency
      AND (p.detail -> 'offline_payment' ->> 'paid_at')::timestamptz = p_payment_paid_at
      AND (p.detail -> 'offline_payment' ->> 'reference') IS NOT DISTINCT FROM NULLIF(trim(p_payment_reference), '')
    ORDER BY p.created_at, p.id LIMIT 1;
    IF dup IS NOT NULL THEN
      RETURN jsonb_build_object('changed', true, 'duplicate', true, 'before', dup -> 'before', 'after', dup -> 'after', 'archive_queued', false);
    END IF;
  END IF;

  IF had AND NOT payment AND cur.plan_id = p_plan AND cur.status = p_status
     AND cur.trial_ends_at IS NOT DISTINCT FROM p_trial_ends_at AND cur.current_period_end IS NOT DISTINCT FROM p_current_period_end THEN
    RETURN jsonb_build_object('changed', false, 'archive_queued', false);
  END IF;

  -- The provider's next event or the sweep's fetch re-applies its state: the admin must say they know.
  IF live AND NOT ack AND (cur.plan_id IS DISTINCT FROM p_plan OR cur.status IS DISTINCT FROM p_status) THEN
    RAISE EXCEPTION 'provider_subscription_live' USING ERRCODE = '22023';
  END IF;
  -- A provider-less paid row needs the date the sweep moves it on from (grace, then suspended).
  IF p_status = 'active' AND p_plan NOT IN ('free','enterprise') AND NOT live AND p_current_period_end IS NULL THEN
    RAISE EXCEPTION 'paid_until_required' USING ERRCODE = '22023';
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

  -- The plan whose limits saved items must fit (src/lib/billing/lifecycle.ts enforcedPlan / switchesPlanLimits).
  was_enforced := CASE WHEN NOT had OR cur.status = 'suspended' THEN NULL
    WHEN cur.status IN ('trialing','active','past_due','grace') THEN cur.plan_id ELSE 'free' END;
  now_enforced := CASE WHEN p_status = 'suspended' THEN NULL
    WHEN p_status IN ('trialing','active','past_due','grace') THEN p_plan ELSE 'free' END;
  IF had AND now_enforced IS NOT NULL AND now_enforced IS DISTINCT FROM was_enforced THEN
    PERFORM crm_platform_queue_plan_limits(p_account, now(), NULL);
    queued := true;
  END IF;

  v_before := CASE WHEN had THEN jsonb_build_object('plan_id', cur.plan_id, 'status', cur.status,
    'trial_ends_at', cur.trial_ends_at, 'current_period_end', cur.current_period_end,
    'plan_version', (SELECT v.version FROM plan_versions v WHERE v.id = cur.plan_version_id)) END;
  v_after := jsonb_build_object('plan_id', p_plan, 'status', p_status, 'trial_ends_at', p_trial_ends_at,
    'current_period_end', p_current_period_end, 'plan_version', (SELECT v.version FROM plan_versions v WHERE v.id = pin));
  detail := jsonb_build_object('before', v_before, 'after', v_after,
    'has_provider_subscription', live, 'acknowledged_provider_subscription', ack, 'archive_queued', queued,
    'offline_payment', CASE WHEN payment THEN jsonb_build_object('amount_minor', p_payment_amount_minor, 'currency', p_payment_currency,
      'paid_at', p_payment_paid_at, 'reference', NULLIF(trim(p_payment_reference), '')) END);
  INSERT INTO platform_audit_log(admin_email, action, target_account_id, target_ref, reason, detail)
    VALUES (email, 'subscription.admin_changed', p_account, p_account::text, left(reason, 1000), detail)
    RETURNING id INTO audit_id;
  INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES (p_account, NULL, 'subscription.admin_changed', p_account::text,
      jsonb_build_object('platform_admin_email', email, 'platform_audit_id', audit_id) || detail);
  RETURN jsonb_build_object('changed', true, 'before', v_before, 'after', v_after, 'archive_queued', queued);
END $$;
REVOKE ALL ON FUNCTION crm_platform_set_subscription(uuid, text, text, text, text, timestamptz, timestamptz, bigint, text, timestamptz, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_set_subscription(uuid, text, text, text, text, timestamptz, timestamptz, bigint, text, timestamptz, text, boolean) TO bodhinox_platform;

-- The previous release's call: never acknowledges a live provider subscription.
CREATE OR REPLACE FUNCTION crm_platform_set_subscription(p_account uuid, p_admin_email text, p_reason text, p_plan text, p_status text,
  p_trial_ends_at timestamptz, p_current_period_end timestamptz,
  p_payment_amount_minor bigint, p_payment_currency text, p_payment_paid_at timestamptz, p_payment_reference text)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT crm_platform_set_subscription(p_account, p_admin_email, p_reason, p_plan, p_status, p_trial_ends_at, p_current_period_end,
    p_payment_amount_minor, p_payment_currency, p_payment_paid_at, p_payment_reference, false)
$$;
REVOKE ALL ON FUNCTION crm_platform_set_subscription(uuid, text, text, text, text, timestamptz, timestamptz, bigint, text, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_set_subscription(uuid, text, text, text, text, timestamptz, timestamptz, bigint, text, timestamptz, text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- From 20261227000000_entitlement_overrides, plus item 1 above.
CREATE OR REPLACE FUNCTION crm_platform_set_entitlement_overrides(p_account uuid, p_features jsonb, p_limits jsonb,
  p_expires_at timestamptz, p_admin_email text, p_reason text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE reason text := trim(p_reason); email text := lower(trim(p_admin_email)); cur account_entitlement_overrides%ROWTYPE;
  had boolean; empty boolean; item record; v_before jsonb; v_after jsonb; audit_id uuid;
  live_before jsonb; live_after jsonb; queued boolean := false;
BEGIN
  IF reason IS NULL OR char_length(reason) < 3 OR char_length(reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = p_account) THEN RAISE EXCEPTION 'unknown_account' USING ERRCODE = '22023'; END IF;
  IF p_features IS NULL OR jsonb_typeof(p_features) <> 'object' OR p_limits IS NULL OR jsonb_typeof(p_limits) <> 'object' THEN
    RAISE EXCEPTION 'invalid_entitlement_override' USING ERRCODE = '22023';
  END IF;
  FOR item IN SELECT * FROM jsonb_each(p_features) LOOP
    IF NOT (item.key = ANY (crm_plan_feature_keys())) OR jsonb_typeof(item.value) <> 'boolean' THEN
      RAISE EXCEPTION 'invalid_entitlement_override' USING ERRCODE = '22023';
    END IF;
  END LOOP;
  FOR item IN SELECT * FROM jsonb_each(p_limits) LOOP
    IF NOT (item.key = ANY (crm_plan_limit_keys()))
       OR NOT (jsonb_typeof(item.value) = 'null' OR (jsonb_typeof(item.value) = 'number'
         AND (item.value::text)::numeric >= 0 AND (item.value::text)::numeric <= 9007199254740991
         AND (item.value::text)::numeric = trunc((item.value::text)::numeric))) THEN
      RAISE EXCEPTION 'invalid_entitlement_override' USING ERRCODE = '22023';
    END IF;
  END LOOP;
  IF p_expires_at IS NOT NULL AND (p_expires_at <= now() OR p_expires_at > now() + interval '10 years') THEN
    RAISE EXCEPTION 'invalid_override_expiry' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('entitlements:' || p_account::text));
  SELECT * INTO cur FROM account_entitlement_overrides WHERE account_id = p_account FOR UPDATE;
  had := FOUND;
  empty := p_features = '{}'::jsonb AND p_limits = '{}'::jsonb;
  IF NOT had AND empty THEN RETURN jsonb_build_object('changed', false, 'before', NULL, 'after', NULL, 'archive_queued', false); END IF;

  v_before := CASE WHEN had THEN jsonb_build_object('features', cur.features, 'limits', cur.limits, 'expires_at', cur.expires_at) END;
  IF empty THEN
    DELETE FROM account_entitlement_overrides WHERE account_id = p_account;
    v_after := NULL;
  ELSE
    INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email, expires_at, updated_at)
      VALUES (p_account, p_features, p_limits, reason, email, p_expires_at, now())
    ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features, limits = EXCLUDED.limits, reason = EXCLUDED.reason,
      set_by_email = EXCLUDED.set_by_email, expires_at = EXCLUDED.expires_at, updated_at = EXCLUDED.updated_at;
    v_after := jsonb_build_object('features', p_features, 'limits', p_limits, 'expires_at', p_expires_at);
  END IF;

  -- The limits that apply now (an expired row applies none) before and after: a change is brought in at once.
  live_before := CASE WHEN had AND (cur.expires_at IS NULL OR cur.expires_at > now()) THEN cur.limits ELSE '{}'::jsonb END;
  live_after := CASE WHEN empty THEN '{}'::jsonb ELSE p_limits END;
  IF live_before IS DISTINCT FROM live_after THEN
    PERFORM crm_platform_queue_plan_limits(p_account, now(), NULL);
    queued := true;
  END IF;
  -- When the override lapses, the plan's limits apply again: the same clean-up runs then (one job per end date).
  IF live_after <> '{}'::jsonb AND p_expires_at IS NOT NULL THEN
    PERFORM crm_platform_queue_plan_limits(p_account, p_expires_at + interval '5 seconds',
      'platform-override-expiry:' || p_account::text || ':' || to_char(p_expires_at AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSUS'));
  END IF;

  INSERT INTO platform_audit_log(admin_email, action, target_account_id, target_ref, reason, detail)
    VALUES (email, 'entitlements.admin_changed', p_account, p_account::text, left(reason, 1000),
      jsonb_build_object('before', v_before, 'after', v_after, 'archive_queued', queued))
    RETURNING id INTO audit_id;
  INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES (p_account, NULL, 'entitlements.admin_changed', p_account::text,
      jsonb_build_object('platform_admin_email', email, 'platform_audit_id', audit_id, 'before', v_before, 'after', v_after));
  RETURN jsonb_build_object('changed', true, 'before', v_before, 'after', v_after, 'archive_queued', queued);
END $$;
REVOKE ALL ON FUNCTION crm_platform_set_entitlement_overrides(uuid, jsonb, jsonb, timestamptz, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_set_entitlement_overrides(uuid, jsonb, jsonb, timestamptz, text, text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- From 20261112100100_plan_versions, plus item 1 above: one clean-up job per moved workspace whose
-- status grants the plan (a suspended one is re-pinned but nothing is archived for a suspension).
CREATE OR REPLACE FUNCTION crm_platform_move_plan_subscribers(p_plan text, p_version integer, p_admin_email text, p_reason text)
RETURNS TABLE(account_id uuid, changed boolean) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE target uuid; cur_version integer; moved_ids uuid[]; acct uuid;
BEGIN
  SELECT v.id, p.current_version INTO target, cur_version FROM plans p
    JOIN plan_versions v ON v.plan_id = p.id AND v.version = p.current_version
    WHERE p.id = p_plan FOR UPDATE OF p;
  IF target IS NULL THEN RAISE EXCEPTION 'unknown_plan' USING ERRCODE = '22023'; END IF;
  IF p_reason IS NULL OR char_length(trim(p_reason)) < 10 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF p_version IS DISTINCT FROM cur_version THEN RAISE EXCEPTION 'stale_version' USING ERRCODE = '40001'; END IF;
  WITH m AS (
    UPDATE account_subscriptions s SET plan_version_id = target
    WHERE s.plan_id = p_plan AND s.status NOT IN ('cancelled','incomplete')
      AND s.plan_version_id IS DISTINCT FROM target
    RETURNING s.account_id AS moved_account)
  SELECT COALESCE(array_agg(m.moved_account), '{}') INTO moved_ids FROM m;
  FOREACH acct IN ARRAY moved_ids LOOP
    PERFORM crm_platform_audit(p_admin_email, 'plan.subscriber_moved', acct, p_plan, p_reason,
      jsonb_build_object('plan', p_plan, 'version', cur_version, 'plan_version_id', target));
  END LOOP;
  PERFORM crm_platform_queue_plan_limits(s.account_id, now(), NULL) FROM account_subscriptions s
    WHERE s.account_id = ANY(moved_ids) AND s.status IN ('trialing','active','past_due','grace');
  PERFORM crm_platform_audit(p_admin_email, 'plan.move_subscribers', NULL, p_plan, p_reason,
    jsonb_build_object('plan', p_plan, 'version', cur_version, 'plan_version_id', target, 'moved', cardinality(moved_ids)));
  RETURN QUERY SELECT s.account_id, s.account_id = ANY(moved_ids) FROM account_subscriptions s
    WHERE s.plan_id = p_plan AND s.plan_version_id = target AND s.status NOT IN ('suspended','cancelled','incomplete');
END $$;
REVOKE ALL ON FUNCTION crm_platform_move_plan_subscribers(text, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_move_plan_subscribers(text, integer, text, text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- From 20261112100100_plan_versions, plus item 1 above: a tightened saved-item limit queues the
-- clean-up for every workspace that takes the live row at once (billing-suspended ones excepted).
CREATE OR REPLACE FUNCTION crm_platform_publish_plan_version(p_plan text, p_features jsonb, p_limits jsonb, p_note text,
  p_admin_email text, p_preview_hash text) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE cur plans%ROWTYPE; next_version integer; k text; old_v jsonb; new_v jsonb; tightened boolean := false;
BEGIN
  SELECT * INTO cur FROM plans WHERE id = p_plan FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_plan' USING ERRCODE = '22023'; END IF;
  PERFORM crm_platform_validate_plan_terms(p_features, p_limits);
  IF p_plan = 'enterprise' THEN
    -- The legacy fallback for every workspace without a subscription: never finite, never fewer features.
    IF EXISTS (SELECT 1 FROM jsonb_each(p_limits) e WHERE jsonb_typeof(e.value) <> 'null') THEN
      RAISE EXCEPTION 'plan_locked' USING ERRCODE = '42501';
    END IF;
    FOR k IN SELECT e.key FROM jsonb_each(cur.features) e WHERE e.value = 'true'::jsonb LOOP
      IF COALESCE(p_features -> k, 'false'::jsonb) <> 'true'::jsonb THEN RAISE EXCEPTION 'plan_locked' USING ERRCODE = '42501'; END IF;
    END LOOP;
  END IF;
  IF p_preview_hash IS DISTINCT FROM crm_platform_plan_hash(p_plan, cur.current_version, p_features, p_limits) THEN
    RAISE EXCEPTION 'preview_mismatch' USING ERRCODE = '40001';
  END IF;
  SELECT COALESCE(max(version), 0) + 1 INTO next_version FROM plan_versions WHERE plan_id = p_plan;
  INSERT INTO plan_versions(plan_id, version, features, limits, note, created_by_email)
    VALUES (p_plan, next_version, p_features, p_limits, left(p_note, 500), lower(trim(p_admin_email)));
  UPDATE plans SET features = p_features, limits = p_limits, current_version = next_version WHERE id = p_plan;
  -- The kinds the downgrade archive handles (src/lib/billing/downgrade.ts KIND_LIMIT).
  FOREACH k IN ARRAY ARRAY['segments','lists','active_flows','active_automations'] LOOP
    old_v := cur.limits -> k; new_v := p_limits -> k;
    IF new_v IS NULL OR jsonb_typeof(new_v) <> 'number' THEN CONTINUE; END IF;
    IF old_v IS NOT NULL AND jsonb_typeof(old_v) = 'number' AND (old_v::text)::numeric <= (new_v::text)::numeric THEN CONTINUE; END IF;
    tightened := true;
  END LOOP;
  IF tightened THEN
    PERFORM crm_platform_queue_plan_limits(pa.account_id, now(), NULL) FROM crm_platform_plan_audience(p_plan) pa
      WHERE NOT EXISTS (SELECT 1 FROM account_subscriptions s WHERE s.account_id = pa.account_id AND s.status = 'suspended');
  END IF;
  PERFORM crm_platform_audit(p_admin_email, 'plan.publish', NULL, p_plan || ':v' || next_version, p_note,
    jsonb_build_object('plan', p_plan, 'version', next_version, 'previous_version', cur.current_version, 'archive_queued', tightened));
  RETURN next_version;
END $$;
REVOKE ALL ON FUNCTION crm_platform_publish_plan_version(text, jsonb, jsonb, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_publish_plan_version(text, jsonb, jsonb, text, text, text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- From 20261112100400_tenant_lifecycle_support (3-argument version, kept), keyset on (created_at, id).
CREATE FUNCTION crm_platform_audit_list(p_account uuid, p_cursor_at timestamptz, p_cursor_id uuid, p_limit integer)
RETURNS TABLE(id uuid, admin_email text, action text, target_account_id uuid, target_ref text, reason text, detail jsonb,
  created_at timestamptz, cursor_at text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT p.id, p.admin_email, p.action, p.target_account_id, p.target_ref, p.reason, p.detail, p.created_at,
    to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  FROM platform_audit_log p
  WHERE (p_account IS NULL OR p.target_account_id = p_account)
    AND (p_cursor_at IS NULL OR (p.created_at, p.id) < (p_cursor_at, COALESCE(p_cursor_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)))
  ORDER BY p.created_at DESC, p.id DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)
$$;
REVOKE ALL ON FUNCTION crm_platform_audit_list(uuid, timestamptz, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_audit_list(uuid, timestamptz, uuid, integer) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- From 20261209000000_platform_overview_subscriptions (5-argument version, kept), keyset on (created_at, id).
CREATE FUNCTION crm_platform_tenants(p_search text, p_cursor_at timestamptz, p_cursor_id uuid, p_limit integer, p_state text, p_plan text)
RETURNS TABLE(account_id uuid, name text, slug text, created_at timestamptz, owner_name text, owner_email text, plan_id text,
  plan_version integer, subscription_status text, subscription_state text, trial_ends_at timestamptz, current_period_end timestamptz,
  has_provider_subscription boolean, lifecycle_status text, block_manual boolean, purge_after timestamptz,
  member_count bigint, whatsapp_numbers bigint, instagram_accounts bigint, last_sign_in_at timestamptz, usage jsonb, cursor_at text)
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
      WHERE c.account_id = a.id AND c.period = to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM')),
    to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  FROM accounts a
  LEFT JOIN auth_users u ON u.id = a.owner_user_id
  LEFT JOIN account_subscriptions s ON s.account_id = a.id
  LEFT JOIN plan_versions v ON v.id = s.plan_version_id
  LEFT JOIN account_lifecycle l ON l.account_id = a.id
  WHERE (p_cursor_at IS NULL OR (a.created_at, a.id) < (p_cursor_at, COALESCE(p_cursor_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)))
    AND (p_search IS NULL OR p_search = '' OR a.id::text = p_search
      OR a.name ILIKE '%' || replace(replace(replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%'
      OR a.slug ILIKE '%' || replace(replace(replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%'
      OR u.email ILIKE '%' || replace(replace(replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%')
    AND (p_state IS NULL
      OR (p_state IN ('admin_suspended','closing') AND COALESCE(l.status, 'active') = p_state)
      OR crm_platform_subscription_state(s.account_id IS NOT NULL, s.status, s.plan_id) = p_state)
    AND (p_plan IS NULL
      OR CASE WHEN s.account_id IS NULL THEN 'enterprise' WHEN s.status IN ('suspended','cancelled','incomplete') THEN 'free' ELSE s.plan_id END = p_plan)
  ORDER BY a.created_at DESC, a.id DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)
$$;
REVOKE ALL ON FUNCTION crm_platform_tenants(text, timestamptz, uuid, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_tenants(text, timestamptz, uuid, integer, text, text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- From 20261210000000_platform_staff, plus item 4 above.
CREATE FUNCTION crm_platform_staff_set_role(p_admin_email text, p_id uuid, p_role text, p_reason text,
  p_actor_is_owner boolean, p_env_owner boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_reason text := btrim(p_reason); v_actor text := lower(btrim(p_admin_email)); cur platform_staff%ROWTYPE;
BEGIN
  IF v_reason IS NULL OR char_length(v_reason) < 3 OR char_length(v_reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_role IS NULL OR p_role NOT IN ('super_admin','billing','support') THEN RAISE EXCEPTION 'invalid_staff_role' USING ERRCODE = '22023'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('platform_staff'));
  -- The actor may have been demoted or removed since their request was let in.
  IF NOT COALESCE(p_actor_is_owner, false) AND NOT EXISTS (SELECT 1 FROM platform_staff s
      WHERE s.removed_at IS NULL AND lower(s.email) = v_actor AND s.role = 'super_admin') THEN
    RAISE EXCEPTION 'platform_forbidden' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO cur FROM platform_staff s WHERE s.id = p_id AND s.removed_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_staff' USING ERRCODE = '22023'; END IF;
  IF lower(cur.email) = v_actor THEN RAISE EXCEPTION 'staff_self' USING ERRCODE = '22023'; END IF;
  IF cur.role = p_role THEN RETURN false; END IF;
  IF cur.role = 'super_admin' AND NOT COALESCE(p_env_owner, false) AND NOT EXISTS (SELECT 1 FROM platform_staff s
      WHERE s.removed_at IS NULL AND s.role = 'super_admin' AND s.id <> p_id) THEN
    RAISE EXCEPTION 'staff_last_super_admin' USING ERRCODE = '22023';
  END IF;
  UPDATE platform_staff s SET role = p_role, updated_at = now() WHERE s.id = p_id;
  PERFORM crm_platform_audit(v_actor, 'staff.role_changed', NULL, p_id::text, v_reason,
    jsonb_build_object('email', cur.email, 'before', cur.role, 'after', p_role));
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION crm_platform_staff_set_role(text, uuid, text, text, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_staff_set_role(text, uuid, text, text, boolean, boolean) TO bodhinox_platform;

CREATE FUNCTION crm_platform_staff_remove(p_admin_email text, p_id uuid, p_reason text, p_actor_is_owner boolean, p_env_owner boolean)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_reason text := btrim(p_reason); v_actor text := lower(btrim(p_admin_email)); cur platform_staff%ROWTYPE;
BEGIN
  IF v_reason IS NULL OR char_length(v_reason) < 3 OR char_length(v_reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('platform_staff'));
  IF NOT COALESCE(p_actor_is_owner, false) AND NOT EXISTS (SELECT 1 FROM platform_staff s
      WHERE s.removed_at IS NULL AND lower(s.email) = v_actor AND s.role = 'super_admin') THEN
    RAISE EXCEPTION 'platform_forbidden' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO cur FROM platform_staff s WHERE s.id = p_id AND s.removed_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_staff' USING ERRCODE = '22023'; END IF;
  IF lower(cur.email) = v_actor THEN RAISE EXCEPTION 'staff_self' USING ERRCODE = '22023'; END IF;
  IF cur.role = 'super_admin' AND NOT COALESCE(p_env_owner, false) AND NOT EXISTS (SELECT 1 FROM platform_staff s
      WHERE s.removed_at IS NULL AND s.role = 'super_admin' AND s.id <> p_id) THEN
    RAISE EXCEPTION 'staff_last_super_admin' USING ERRCODE = '22023';
  END IF;
  UPDATE platform_staff s SET removed_at = now(), updated_at = now() WHERE s.id = p_id;
  PERFORM crm_platform_audit(v_actor, 'staff.removed', NULL, p_id::text, v_reason, jsonb_build_object('email', cur.email, 'role', cur.role));
END $$;
REVOKE ALL ON FUNCTION crm_platform_staff_remove(text, uuid, text, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_staff_remove(text, uuid, text, boolean, boolean) TO bodhinox_platform;

-- The previous release's calls: the actor counts as a staff member (an env owner is refused until the new release).
CREATE OR REPLACE FUNCTION crm_platform_staff_set_role(p_admin_email text, p_id uuid, p_role text, p_reason text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT crm_platform_staff_set_role(p_admin_email, p_id, p_role, p_reason, false, false)
$$;
REVOKE ALL ON FUNCTION crm_platform_staff_set_role(text, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_staff_set_role(text, uuid, text, text) TO bodhinox_platform;

CREATE OR REPLACE FUNCTION crm_platform_staff_remove(p_admin_email text, p_id uuid, p_reason text) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT crm_platform_staff_remove(p_admin_email, p_id, p_reason, false, false)
$$;
REVOKE ALL ON FUNCTION crm_platform_staff_remove(text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_staff_remove(text, uuid, text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- From 20261211000000_demo_workspace, plus a required reason (item 5 above).
CREATE FUNCTION crm_platform_demo_create(p_admin_email text, p_owner uuid, p_reason text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_actor text := lower(btrim(p_admin_email)); v_reason text := btrim(p_reason); v_account uuid := gen_random_uuid();
  v_slug text; v_plan text; v_version uuid; v_user auth_users%ROWTYPE; n int := 1;
BEGIN
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF v_reason IS NULL OR char_length(v_reason) < 10 OR char_length(v_reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('platform_demo'));
  IF EXISTS (SELECT 1 FROM accounts a WHERE a.is_demo) THEN RAISE EXCEPTION 'demo_exists' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_user FROM auth_users u
    WHERE u.id = p_owner AND u.email_verified_at IS NOT NULL AND u.disabled_at IS NULL AND u.deleted_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'demo_owner_invalid' USING ERRCODE = '22023'; END IF;
  SELECT p.id, v.id INTO v_plan, v_version FROM plans p JOIN plan_versions v ON v.plan_id = p.id AND v.version = p.current_version
    WHERE p.id <> 'enterprise' ORDER BY p.sort DESC, p.id LIMIT 1;
  IF v_plan IS NULL THEN RAISE EXCEPTION 'unknown_plan' USING ERRCODE = '22023'; END IF;

  v_slug := 'demo';
  WHILE EXISTS (SELECT 1 FROM accounts a WHERE lower(a.slug) = v_slug) LOOP
    n := n + 1;
    v_slug := 'demo-' || n;
  END LOOP;
  INSERT INTO accounts(id, name, owner_user_id, slug, is_demo) VALUES (v_account, 'Bodhinox Connect Demo', p_owner, v_slug, true);
  INSERT INTO account_memberships(account_id, user_id, role) VALUES (v_account, p_owner, 'owner');
  INSERT INTO profiles(user_id, full_name, email, account_id, account_role)
    VALUES (p_owner, v_user.full_name, v_user.email, v_account, 'owner') ON CONFLICT (user_id) DO NOTHING;
  INSERT INTO account_subscriptions(account_id, plan_id, status, plan_version_id) VALUES (v_account, v_plan, 'active', v_version);
  INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
    VALUES ('platform.demo_seed', v_account, jsonb_build_object('mode', 'seed', 'by', v_actor), 'demo-seed:' || v_account::text || ':created', 5);
  PERFORM crm_platform_audit(v_actor, 'demo.created', v_account, v_account::text, v_reason,
    jsonb_build_object('slug', v_slug, 'plan_id', v_plan, 'owner_user_id', p_owner));
  RETURN v_account;
END $$;
REVOKE ALL ON FUNCTION crm_platform_demo_create(text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_demo_create(text, uuid, text) TO bodhinox_platform;

CREATE FUNCTION crm_platform_demo_reset(p_admin_email text, p_reason text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_actor text := lower(btrim(p_admin_email)); v_reason text := btrim(p_reason); v_account uuid; queued integer;
BEGIN
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF v_reason IS NULL OR char_length(v_reason) < 10 OR char_length(v_reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  SELECT a.id INTO v_account FROM accounts a WHERE a.is_demo ORDER BY a.created_at LIMIT 1;
  IF v_account IS NULL THEN RAISE EXCEPTION 'no_demo' USING ERRCODE = '22023'; END IF;
  INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
    VALUES ('platform.demo_seed', v_account, jsonb_build_object('mode', 'reset', 'by', v_actor),
      'demo-seed:' || v_account::text || ':reset:' || to_char(now(), 'YYYYMMDDHH24MI'), 5)
    ON CONFLICT (dedupe_key) DO NOTHING;
  GET DIAGNOSTICS queued = ROW_COUNT;
  PERFORM crm_platform_audit(v_actor, 'demo.reset', v_account, v_account::text, v_reason, jsonb_build_object('queued', queued > 0));
  RETURN v_account;
END $$;
REVOKE ALL ON FUNCTION crm_platform_demo_reset(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_demo_reset(text, text) TO bodhinox_platform;

-- The previous release's calls carry no reason: refused.
CREATE OR REPLACE FUNCTION crm_platform_demo_create(p_admin_email text, p_owner uuid) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT crm_platform_demo_create(p_admin_email, p_owner, NULL)
$$;
REVOKE ALL ON FUNCTION crm_platform_demo_create(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_demo_create(text, uuid) TO bodhinox_platform;

CREATE OR REPLACE FUNCTION crm_platform_demo_reset(p_admin_email text) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT crm_platform_demo_reset(p_admin_email, NULL)
$$;
REVOKE ALL ON FUNCTION crm_platform_demo_reset(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_demo_reset(text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- From 20261112100300_billing_reconciliation, plus a required reason (item 5 above).
CREATE OR REPLACE FUNCTION crm_platform_billing_refetch(p_account uuid, p_admin_email text, p_reason text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE queued integer; v_reason text := btrim(p_reason);
BEGIN
  IF v_reason IS NULL OR char_length(v_reason) < 10 OR char_length(v_reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM account_subscriptions s WHERE s.account_id = p_account AND s.provider_subscription_id IS NOT NULL) THEN
    RETURN false;
  END IF;
  INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
    VALUES ('billing.lifecycle_sweep', p_account, '{}'::jsonb,
      'billing-refetch:' || p_account::text || ':' || to_char(now(), 'YYYYMMDDHH24MI'), 3)
    ON CONFLICT (dedupe_key) DO NOTHING;
  GET DIAGNOSTICS queued = ROW_COUNT;
  PERFORM crm_platform_audit(p_admin_email, 'billing.refetch', p_account, p_account::text, v_reason,
    jsonb_build_object('queued', queued > 0));
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION crm_platform_billing_refetch(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_billing_refetch(uuid, text, text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- From 20261228000000_platform_console_data; the window ends today in the workspace's time zone.
CREATE OR REPLACE FUNCTION crm_platform_tenant_activity(p_account uuid, p_days integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH zone AS (
    SELECT COALESCE((SELECT s.timezone FROM workspace_inbox_settings s
      WHERE s.account_id = p_account AND EXISTS (SELECT 1 FROM pg_timezone_names z WHERE z.name = s.timezone)), 'Asia/Kolkata') AS tz),
  span AS (
    SELECT LEAST(GREATEST(COALESCE(p_days, 30), 7), 90) AS n, (now() AT TIME ZONE zone.tz)::date AS today FROM zone),
  d AS (
    SELECT x.day, x.messages_in, x.messages_out, x.messages_by_channel, x.conversations_opened, x.conversations_resolved,
      x.ai_replies, x.ai_handoffs, x.paid_orders, x.bookings
    FROM analytics_daily x CROSS JOIN span
    WHERE x.account_id = p_account AND x.day > span.today - span.n AND x.day <= span.today)
  SELECT jsonb_build_object(
    'days', span.n, 'from', span.today - span.n + 1, 'to', span.today,
    'messages_in', (SELECT COALESCE(sum(d.messages_in), 0) FROM d),
    'messages_out', (SELECT COALESCE(sum(d.messages_out), 0) FROM d),
    'messages_by_channel', (SELECT COALESCE(jsonb_object_agg(z.channel, jsonb_build_object('in', z.i, 'out', z.o)), '{}'::jsonb)
      FROM (SELECT c.key AS channel,
          sum(CASE WHEN c.value->>'in' ~ '^[0-9]{1,12}$' THEN (c.value->>'in')::bigint ELSE 0 END) AS i,
          sum(CASE WHEN c.value->>'out' ~ '^[0-9]{1,12}$' THEN (c.value->>'out')::bigint ELSE 0 END) AS o
        FROM d CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(d.messages_by_channel) = 'object' THEN d.messages_by_channel ELSE '{}'::jsonb END) c
        WHERE jsonb_typeof(c.value) = 'object'
        GROUP BY c.key) z),
    'conversations_opened', (SELECT COALESCE(sum(d.conversations_opened), 0) FROM d),
    'conversations_resolved', (SELECT COALESCE(sum(d.conversations_resolved), 0) FROM d),
    'ai_replies', (SELECT COALESCE(sum(d.ai_replies), 0) FROM d),
    'ai_handoffs', (SELECT COALESCE(sum(d.ai_handoffs), 0) FROM d),
    'paid_orders', (SELECT COALESCE(sum(d.paid_orders), 0) FROM d),
    'bookings', (SELECT COALESCE(sum(d.bookings), 0) FROM d),
    'series', (SELECT jsonb_agg(jsonb_build_object('day', g.day, 'messages_in', COALESCE(d.messages_in, 0), 'messages_out', COALESCE(d.messages_out, 0))
        ORDER BY g.day)
      FROM (SELECT (span.today - k) AS day FROM generate_series(0, span.n - 1) k) g LEFT JOIN d ON d.day = g.day))
  FROM span
  WHERE EXISTS (SELECT 1 FROM accounts a WHERE a.id = p_account)
$$;
REVOKE ALL ON FUNCTION crm_platform_tenant_activity(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_tenant_activity(uuid, integer) TO bodhinox_platform;
