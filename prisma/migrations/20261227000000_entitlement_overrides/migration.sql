-- Per-workspace entitlement overrides set by a platform super admin (docs/billing-limits.md).
--
-- account_entitlement_overrides: at most one row per workspace. features: feature key -> boolean
--   (wins over the plan); limits: limit key -> non-negative integer, or JSON null = unlimited (replaces
--   the plan's limit; add-ons still add to a finite value); an absent key is no override. expires_at
--   NULL = until removed; an expired row is ignored at read time (no sweeper). FORCE RLS; no role has a
--   table grant. tenant_read exists only so the tenancy sweep sees the table confined to its workspace.
-- billing_entitlement_override(): the app and worker read path, the pattern of billing_addon_totals():
--   features, limits and expires_at of the unexpired override of app_account_id()'s workspace only
--   (never the reason or the admin's email). Called inside getEntitlements' one query.
-- crm_platform_entitlements(account): console read (bodhinox_platform only): the plan the workspace
--   resolves to (as getEntitlements), raw plan terms, active add-on totals per kind, the override row
--   (expired included, so the console can show it) and current usage per limit key
--   (crm_platform_usage_value). The effective values are computed in TypeScript by the same merge as
--   the gates (src/lib/billing/entitlements.ts).
-- crm_platform_set_entitlement_overrides(...): validates keys against crm_plan_feature_keys() /
--   crm_plan_limit_keys(), value types, reason 3..500 characters and expires_at (future, within 10
--   years, or NULL); replaces the whole set (two empty objects delete the row); writes the platform
--   audit row and the workspace's audit row (action 'entitlements.admin_changed', before/after
--   overrides: keys, booleans, integers and the end date only) in the same call.
-- Additive: a new table and new functions.
SET LOCAL lock_timeout = '5s';

CREATE TABLE account_entitlement_overrides (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  features jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(features) = 'object'),
  limits jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(limits) = 'object'),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 500),
  set_by_email text NOT NULL CHECK (char_length(set_by_email) BETWEEN 3 AND 254 AND set_by_email LIKE '%@%'),
  expires_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE account_entitlement_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_entitlement_overrides FORCE ROW LEVEL SECURITY;
REVOKE ALL ON account_entitlement_overrides FROM PUBLIC;
-- No grant goes with this policy: tenant roles read only through billing_entitlement_override().
CREATE POLICY tenant_read ON account_entitlement_overrides FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
-- The definers below run as the owner, which FORCE RLS also binds.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY entitlement_overrides_owner ON account_entitlement_overrides FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- ---------------------------------------------------------------------------
CREATE FUNCTION billing_entitlement_override() RETURNS TABLE(features jsonb, limits jsonb, expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT o.features, o.limits, o.expires_at FROM account_entitlement_overrides o
  WHERE o.account_id = app_account_id() AND (o.expires_at IS NULL OR o.expires_at > now())
$$;
REVOKE ALL ON FUNCTION billing_entitlement_override() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_entitlement_override() TO bodhinox_app, bodhinox_worker;

-- ---------------------------------------------------------------------------
-- NULL for an unknown workspace. Plan resolution as getEntitlements: no subscription -> enterprise;
-- suspended, cancelled or incomplete -> free (live row); otherwise the plan, held to its pinned version.
CREATE FUNCTION crm_platform_entitlements(p_account uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH sub AS (
    SELECT CASE WHEN s.status IN ('suspended','cancelled','incomplete') THEN 'free' ELSE s.plan_id END AS plan_id,
      CASE WHEN s.status IN ('suspended','cancelled','incomplete') THEN NULL ELSE s.plan_version_id END AS version_id
    FROM account_subscriptions s WHERE s.account_id = p_account)
  SELECT jsonb_build_object(
    'plan', jsonb_build_object('id', p.id, 'name', p.name, 'version', v.version,
      'features', COALESCE(v.features, p.features, '{}'::jsonb), 'limits', COALESCE(v.limits, p.limits, '{}'::jsonb)),
    'addons', (SELECT COALESCE(jsonb_object_agg(t.kind, t.quantity), '{}'::jsonb) FROM (
      SELECT ad.kind, sum(ad.quantity)::bigint AS quantity FROM add_ons ad
      WHERE ad.account_id = p_account AND ad.status = 'active' AND ad.starts_at <= now() AND (ad.ends_at IS NULL OR ad.ends_at > now())
      GROUP BY ad.kind) t),
    'usage', (SELECT jsonb_object_agg(k.key, crm_platform_usage_value(p_account, k.key)) FROM unnest(crm_plan_limit_keys()) AS k(key)),
    'override', (SELECT jsonb_build_object('features', o.features, 'limits', o.limits, 'reason', o.reason,
        'set_by_email', o.set_by_email, 'updated_at', o.updated_at, 'expires_at', o.expires_at)
      FROM account_entitlement_overrides o WHERE o.account_id = p_account))
  FROM accounts a
  JOIN plans p ON p.id = COALESCE((SELECT plan_id FROM sub), 'enterprise')
  LEFT JOIN plan_versions v ON v.id = (SELECT version_id FROM sub) AND v.plan_id = p.id
  WHERE a.id = p_account
$$;
REVOKE ALL ON FUNCTION crm_platform_entitlements(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_entitlements(uuid) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
CREATE FUNCTION crm_platform_set_entitlement_overrides(p_account uuid, p_features jsonb, p_limits jsonb,
  p_expires_at timestamptz, p_admin_email text, p_reason text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE reason text := trim(p_reason); email text := lower(trim(p_admin_email)); cur account_entitlement_overrides%ROWTYPE;
  had boolean; empty boolean; item record; v_before jsonb; v_after jsonb; audit_id uuid;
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
  IF NOT had AND empty THEN RETURN jsonb_build_object('changed', false, 'before', NULL, 'after', NULL); END IF;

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

  INSERT INTO platform_audit_log(admin_email, action, target_account_id, target_ref, reason, detail)
    VALUES (email, 'entitlements.admin_changed', p_account, p_account::text, left(reason, 1000),
      jsonb_build_object('before', v_before, 'after', v_after))
    RETURNING id INTO audit_id;
  INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES (p_account, NULL, 'entitlements.admin_changed', p_account::text,
      jsonb_build_object('platform_admin_email', email, 'platform_audit_id', audit_id, 'before', v_before, 'after', v_after));
  RETURN jsonb_build_object('changed', true, 'before', v_before, 'after', v_after);
END $$;
REVOKE ALL ON FUNCTION crm_platform_set_entitlement_overrides(uuid, jsonb, jsonb, timestamptz, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_set_entitlement_overrides(uuid, jsonb, jsonb, timestamptz, text, text) TO bodhinox_platform;
