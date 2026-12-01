-- Platform console: one demo workspace for showing the product to prospects.
--
-- accounts.is_demo (boolean, NOT NULL DEFAULT false): a metadata-only add; the
--   previous release ignores it. A demo workspace refuses every outbound send
--   and every channel connection (src/lib/platform/demo.ts and the shared send
--   gates), is left out of the console overview counts, and is filled with
--   fictional sample data by the worker job 'platform.demo_seed'.
-- crm_platform_demo(): the demo workspace (id, name, link name, owner email,
--   created, last seed/reset request, the latest seed job status, and when the
--   last seed finished with the row counts it recorded in its 'demo.seeded'
--   audit row), or NULL. The seed job writes that row through
--   crm_platform_audit (worker grant), so no tenant table is read here.
-- crm_platform_demo_create(admin_email, owner_user_id): creates the one demo
--   workspace (demo_exists when one is there), named "Bodhinox Connect Demo",
--   link name 'demo' (or 'demo-2', ... when taken), owned by the acting
--   admin's verified user (demo_owner_invalid otherwise) with an owner
--   membership, on the highest plan except the 'enterprise' fallback, pinned
--   to its current version, marks it is_demo, audits 'demo.created' and queues
--   the seed job in the same call (queued before the console is answered).
-- crm_platform_demo_reset(admin_email): audits 'demo.reset' and queues the
--   job with mode 'reset' (no_demo when there is none).
-- crm_platform_overview(): same signature and shape; the demo workspace is
--   no longer counted (workspaces, states, plans, sign-ups, channels).
-- Owner INSERT policies on account_memberships and profiles let the create
--   definer add the owner membership when the migration owner is subject to
--   the tables' forced RLS (skipped for a superuser owner, which bypasses it).
-- All three new functions are executable by bodhinox_platform only. Additive.
SET LOCAL lock_timeout = '5s';

ALTER TABLE accounts ADD COLUMN is_demo boolean NOT NULL DEFAULT false;

DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY demo_owner_insert ON account_memberships FOR INSERT TO %I WITH CHECK (true)', current_user); -- additive-exception: owner-only insert policy for crm_platform_demo_create, skipped for a superuser owner
    EXECUTE format('CREATE POLICY demo_owner_insert ON profiles FOR INSERT TO %I WITH CHECK (true)', current_user); -- additive-exception: owner-only insert policy for crm_platform_demo_create, skipped for a superuser owner
  END IF;
END $$;

-- ---------------------------------------------------------------------------
CREATE FUNCTION crm_platform_demo() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT jsonb_build_object(
    'account_id', a.id, 'name', a.name, 'slug', a.slug, 'created_at', a.created_at, 'owner_email', u.email,
    'last_requested_at', (SELECT max(p.created_at) FROM platform_audit_log p
      WHERE p.target_account_id = a.id AND p.action IN ('demo.created', 'demo.reset')),
    'seed_status', (SELECT j.status FROM jobs j WHERE j.tenant_id = a.id AND j.type = 'platform.demo_seed'
      ORDER BY j.created_at DESC LIMIT 1),
    -- Written by the seed job through crm_platform_audit when it finishes: when, and the rows it counted then.
    'seeded_at', s.created_at,
    'counts', COALESCE(s.detail -> 'counts', '{}'::jsonb))
  FROM accounts a
  LEFT JOIN LATERAL (SELECT p.created_at, p.detail FROM platform_audit_log p
    WHERE p.target_account_id = a.id AND p.action = 'demo.seeded' ORDER BY p.created_at DESC LIMIT 1) s ON true
  LEFT JOIN auth_users u ON u.id = a.owner_user_id
  WHERE a.is_demo
  ORDER BY a.created_at
  LIMIT 1
$$;
REVOKE ALL ON FUNCTION crm_platform_demo() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_demo() TO bodhinox_platform;

-- ---------------------------------------------------------------------------
CREATE FUNCTION crm_platform_demo_create(p_admin_email text, p_owner uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_actor text := lower(btrim(p_admin_email)); v_account uuid := gen_random_uuid(); v_slug text; v_plan text;
  v_version uuid; v_user auth_users%ROWTYPE; n int := 1;
BEGIN
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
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
  PERFORM crm_platform_audit(v_actor, 'demo.created', v_account, v_account::text, NULL,
    jsonb_build_object('slug', v_slug, 'plan_id', v_plan, 'owner_user_id', p_owner));
  RETURN v_account;
END $$;
REVOKE ALL ON FUNCTION crm_platform_demo_create(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_demo_create(text, uuid) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- Returns the demo workspace id. One reset per minute is queued (a second click in the same minute is the same job).
CREATE FUNCTION crm_platform_demo_reset(p_admin_email text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_actor text := lower(btrim(p_admin_email)); v_account uuid; queued integer;
BEGIN
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  SELECT a.id INTO v_account FROM accounts a WHERE a.is_demo ORDER BY a.created_at LIMIT 1;
  IF v_account IS NULL THEN RAISE EXCEPTION 'no_demo' USING ERRCODE = '22023'; END IF;
  INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
    VALUES ('platform.demo_seed', v_account, jsonb_build_object('mode', 'reset', 'by', v_actor),
      'demo-seed:' || v_account::text || ':reset:' || to_char(now(), 'YYYYMMDDHH24MI'), 5)
    ON CONFLICT (dedupe_key) DO NOTHING;
  GET DIAGNOSTICS queued = ROW_COUNT;
  PERFORM crm_platform_audit(v_actor, 'demo.reset', v_account, v_account::text, NULL, jsonb_build_object('queued', queued > 0));
  RETURN v_account;
END $$;
REVOKE ALL ON FUNCTION crm_platform_demo_reset(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_demo_reset(text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- Same signature and shape as 20261209000000_platform_overview_subscriptions; the demo workspace is not counted.
CREATE OR REPLACE FUNCTION crm_platform_overview() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH w AS (
    SELECT a.created_at, s.status, s.trial_ends_at, s.current_period_end,
      crm_platform_subscription_state(s.account_id IS NOT NULL, s.status, s.plan_id) AS state,
      CASE WHEN s.account_id IS NULL THEN 'enterprise' WHEN s.status IN ('suspended','cancelled','incomplete') THEN 'free' ELSE s.plan_id END AS plan,
      COALESCE(l.status, 'active') AS lifecycle
    FROM accounts a
    LEFT JOIN account_subscriptions s ON s.account_id = a.id
    LEFT JOIN account_lifecycle l ON l.account_id = a.id
    WHERE NOT a.is_demo)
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
    'whatsapp_numbers', (SELECT count(*) FROM whatsapp_config c JOIN accounts a ON a.id = c.account_id WHERE c.status = 'connected' AND NOT a.is_demo),
    'instagram_accounts', (SELECT count(*) FROM instagram_accounts x JOIN accounts a ON a.id = x.account_id WHERE x.status <> 'disconnected' AND NOT a.is_demo))
  FROM w
$$;
REVOKE ALL ON FUNCTION crm_platform_overview() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_overview() TO bodhinox_platform;
