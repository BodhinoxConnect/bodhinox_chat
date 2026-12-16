-- Platform console data (read-only): owners and their workspaces, and a
-- workspace's channels, activity and team.
--
-- crm_platform_owners(search, cursor_at, cursor_user, limit): one row per
--   accounts.owner_user_id with the owner's name, email, sign-up, newest sign-in
--   (auth_sessions.created_at, any workspace) and their workspaces. Newest owner
--   first (sign-up = auth_users.created_at, else the oldest workspace's
--   created_at), keyset paged on (signed_up_at, user_id); cursor_at is
--   signed_up_at at microsecond precision for the next page.
-- crm_platform_owner(user): the same for one owner plus whether an MFA factor is
--   verified and their trial record (billing_trials: started, ends, workspace).
--   NULL when the user owns no workspace.
-- crm_platform_tenant_channels(account): WhatsApp numbers and Instagram accounts
--   (status and health metadata) and workspace_channels flags.
-- crm_platform_tenant_activity(account, days): analytics_daily sums over the last
--   7..90 days (India date, as the usage counters) and a per-day in/out series.
-- crm_platform_tenant_members(account): name, email, role, joined, newest sign-in
--   in this workspace, and whether an agent/viewer is limited to some channels.
-- crm_platform_tenant(account): same signature and return type as
--   20261212000000; adds owner_user_id, owner_name, is_main, is_demo,
--   payment_method_on_file and trial.
--
-- Counts and channel metadata only: every SELECT list is explicit. Never
-- access_token, access_token_enc, verify_token(_hash), forms keys, password
-- hashes, MFA secrets, message text, contacts, orders or revenue_minor.
-- Every function is STABLE, SECURITY DEFINER with a pinned search_path, revoked
-- from PUBLIC and executable by bodhinox_platform only. The workspace-list
-- helper crm_platform_owner_workspaces is not granted to anyone (the definers
-- run it as its owner). Additive: functions and owner read policies only.
SET LOCAL lock_timeout = '5s';

-- FORCE RLS applies to the definer too: owner SELECT policies on the tables these
-- functions newly read, created only where the migration owner has none yet. A
-- superuser or BYPASSRLS owner (Railway's default) needs none, so nothing is
-- created and no table lock is taken there.
DO $$ DECLARE t text; BEGIN -- additive-exception: read-only owner policies for the platform console definers, as in 20261216000000_plan_catalogue_pricing; skipped for a superuser owner
  IF (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN RETURN; END IF;
  FOREACH t IN ARRAY ARRAY['workspace_channels','analytics_daily','member_channel_scopes','billing_trials',
    'accounts','account_memberships','account_subscriptions','account_lifecycle','whatsapp_config','instagram_accounts'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = t
        AND current_user::name = ANY(p.roles) AND p.cmd IN ('SELECT','ALL')) THEN
      EXECUTE format('CREATE POLICY platform_owner_read ON %I FOR SELECT TO %I USING (true)', t, current_user);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- The workspaces of the given owners, one jsonb array per owner, oldest first.
-- is_main = the owner's oldest workspace (created_at, then id). The plan is the
-- one the workspace resolves to (no row = enterprise; suspended, cancelled or
-- incomplete = the live free row, version null). Set-based: one pass over the
-- owners' accounts and one grouped count per channel/member table, through their
-- (account_id, ...) unique indexes.
CREATE FUNCTION crm_platform_owner_workspaces(p_users uuid[]) RETURNS TABLE(owner_user_id uuid, workspaces jsonb)
LANGUAGE sql STABLE SET search_path=public,pg_temp AS $$
  WITH w AS (
    SELECT a.id, a.owner_user_id, a.name, a.slug, a.created_at, a.is_demo,
      row_number() OVER (PARTITION BY a.owner_user_id ORDER BY a.created_at, a.id) = 1 AS is_main
    FROM accounts a WHERE a.owner_user_id = ANY(p_users)),
  wa AS (SELECT c.account_id, count(*) AS n FROM whatsapp_config c
    WHERE c.account_id IN (SELECT w.id FROM w) AND c.status = 'connected' GROUP BY c.account_id),
  ig AS (SELECT x.account_id, count(*) AS n FROM instagram_accounts x
    WHERE x.account_id IN (SELECT w.id FROM w) AND x.status <> 'disconnected' GROUP BY x.account_id),
  mem AS (SELECT m.account_id, count(*) AS n FROM account_memberships m
    WHERE m.account_id IN (SELECT w.id FROM w) GROUP BY m.account_id)
  SELECT w.owner_user_id, jsonb_agg(jsonb_build_object(
      'account_id', w.id, 'name', w.name, 'slug', w.slug, 'created_at', w.created_at,
      'is_main', w.is_main, 'is_demo', w.is_demo,
      'plan_id', CASE WHEN s.account_id IS NULL THEN 'enterprise' WHEN s.status IN ('suspended','cancelled','incomplete') THEN 'free' ELSE s.plan_id END,
      'plan_version', CASE WHEN s.status IN ('suspended','cancelled','incomplete') THEN NULL ELSE v.version END,
      'subscription_status', s.status,
      'subscription_state', crm_platform_subscription_state(s.account_id IS NOT NULL, s.status, s.plan_id),
      'lifecycle_status', COALESCE(l.status, 'active'),
      'whatsapp_numbers', COALESCE(wa.n, 0), 'instagram_accounts', COALESCE(ig.n, 0), 'member_count', COALESCE(mem.n, 0))
    ORDER BY w.created_at, w.id)
  FROM w
  LEFT JOIN account_subscriptions s ON s.account_id = w.id
  LEFT JOIN plan_versions v ON v.id = s.plan_version_id
  LEFT JOIN account_lifecycle l ON l.account_id = w.id
  LEFT JOIN wa ON wa.account_id = w.id
  LEFT JOIN ig ON ig.account_id = w.id
  LEFT JOIN mem ON mem.account_id = w.id
  GROUP BY w.owner_user_id
$$;
REVOKE ALL ON FUNCTION crm_platform_owner_workspaces(uuid[]) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Search matches the owner's name or email, a workspace name or link name, or an
-- exact user / workspace id. Owners are grouped from one pass over accounts (no
-- per-owner subquery); sign-ins and workspaces are read for the page's owners only.
CREATE FUNCTION crm_platform_owners(p_search text, p_cursor_at timestamptz, p_cursor_user uuid, p_limit integer)
RETURNS TABLE(user_id uuid, name text, email text, signed_up_at timestamptz, last_sign_in_at timestamptz,
  workspace_count bigint, workspaces jsonb, cursor_at text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH q AS (
    SELECT NULLIF(trim(p_search), '') AS s,
      '%' || replace(replace(replace(trim(p_search), '\', '\\'), '%', '\%'), '_', '\_') || '%' AS pat),
  o AS (
    SELECT a.owner_user_id AS user_id, count(*) AS n, min(a.created_at) AS first_at,
      COALESCE(bool_or(q.s IS NOT NULL AND (a.id::text = q.s OR a.name ILIKE q.pat OR a.slug ILIKE q.pat)), false) AS ws_match
    FROM accounts a CROSS JOIN q
    GROUP BY a.owner_user_id),
  page AS (
    SELECT o.user_id, u.full_name, u.email, COALESCE(u.created_at, o.first_at) AS signed_up_at, o.n
    FROM o CROSS JOIN q
    LEFT JOIN auth_users u ON u.id = o.user_id
    WHERE (q.s IS NULL OR o.ws_match OR o.user_id::text = q.s OR u.full_name ILIKE q.pat OR u.email ILIKE q.pat)
      AND (p_cursor_at IS NULL OR (COALESCE(u.created_at, o.first_at), o.user_id)
        < (p_cursor_at, COALESCE(p_cursor_user, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)))
    ORDER BY COALESCE(u.created_at, o.first_at) DESC, o.user_id DESC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)),
  seen AS (
    SELECT se.user_id, max(se.created_at) AS at FROM auth_sessions se
    WHERE se.user_id IN (SELECT page.user_id FROM page) GROUP BY se.user_id)
  SELECT p.user_id, p.full_name, p.email, p.signed_up_at, seen.at, p.n, COALESCE(ws.workspaces, '[]'::jsonb),
    to_char(p.signed_up_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  FROM page p
  LEFT JOIN seen ON seen.user_id = p.user_id
  LEFT JOIN crm_platform_owner_workspaces(ARRAY(SELECT page.user_id FROM page)) ws ON ws.owner_user_id = p.user_id
  ORDER BY p.signed_up_at DESC, p.user_id DESC
$$;
REVOKE ALL ON FUNCTION crm_platform_owners(text, timestamptz, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_owners(text, timestamptz, uuid, integer) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
CREATE FUNCTION crm_platform_owner(p_user uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT jsonb_build_object(
    'user_id', p_user, 'name', u.full_name, 'email', u.email,
    'signed_up_at', COALESCE(u.created_at, o.first_at),
    'last_sign_in_at', (SELECT max(se.created_at) FROM auth_sessions se WHERE se.user_id = p_user),
    'workspace_count', o.n,
    'workspaces', COALESCE((SELECT ws.workspaces FROM crm_platform_owner_workspaces(ARRAY[p_user]) ws), '[]'::jsonb),
    'mfa_enrolled', EXISTS (SELECT 1 FROM auth_mfa_factors f WHERE f.user_id = p_user AND f.verified_at IS NOT NULL),
    'trial', (SELECT jsonb_build_object('started_at', t.started_at, 'ends_at', t.ends_at, 'account_id', t.account_id, 'account_name', ta.name)
      FROM billing_trials t LEFT JOIN accounts ta ON ta.id = t.account_id WHERE t.user_id = p_user))
  FROM (SELECT count(*) AS n, min(a.created_at) AS first_at FROM accounts a WHERE a.owner_user_id = p_user) o
  LEFT JOIN auth_users u ON u.id = p_user
  WHERE o.n > 0
$$;
REVOKE ALL ON FUNCTION crm_platform_owner(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_owner(uuid) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- health_error is a category code ('token', ...); meta_account_detail is left out.
CREATE FUNCTION crm_platform_tenant_channels(p_account uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT jsonb_build_object(
    'whatsapp_numbers', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', c.id, 'display_name', c.display_name, 'phone_number_id', c.phone_number_id, 'waba_id', c.waba_id,
        'status', c.status, 'is_default', c.is_default, 'quality_rating', c.quality_rating,
        'messaging_limit_tier', c.messaging_limit_tier, 'name_status', c.name_status, 'connected_at', c.connected_at,
        'health_checked_at', c.health_checked_at, 'health_error', c.health_error,
        'meta_account_event', c.meta_account_event, 'meta_account_event_at', c.meta_account_event_at)
        ORDER BY c.is_default DESC, c.created_at, c.id), '[]'::jsonb)
      FROM whatsapp_config c WHERE c.account_id = a.id),
    'instagram_accounts', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', x.id, 'username', x.username, 'name', x.name, 'status', x.status, 'connection_kind', x.connection_kind,
        'connected_at', x.connected_at, 'disconnected_at', x.disconnected_at, 'token_expires_at', x.token_expires_at,
        'last_webhook_at', x.last_webhook_at, 'last_error_code', x.last_error_code, 'webhook_subscribed_at', x.webhook_subscribed_at)
        ORDER BY x.connected_at, x.id), '[]'::jsonb)
      FROM instagram_accounts x WHERE x.account_id = a.id),
    'channels', (SELECT COALESCE(jsonb_agg(jsonb_build_object('channel', w.channel, 'enabled', w.enabled, 'enabled_at', w.enabled_at)
        ORDER BY w.channel), '[]'::jsonb)
      FROM workspace_channels w WHERE w.account_id = a.id))
  FROM accounts a WHERE a.id = p_account
$$;
REVOKE ALL ON FUNCTION crm_platform_tenant_channels(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_tenant_channels(uuid) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- p_days is clamped to 7..90 (default 30); the window ends today (India date).
-- Reads analytics_daily by its (account_id, day) primary key. Counts only:
-- revenue_minor and the first-reply arrays are not read.
CREATE FUNCTION crm_platform_tenant_activity(p_account uuid, p_days integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH span AS (
    SELECT LEAST(GREATEST(COALESCE(p_days, 30), 7), 90) AS n, (now() AT TIME ZONE 'Asia/Kolkata')::date AS today),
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

-- ---------------------------------------------------------------------------
-- Owners first, then admins, agents, viewers; each by join date. Sign-ins through
-- the auth_sessions (account_id, id) unique index. channel_limited mirrors
-- member_channel_allows: only an agent or viewer with a scope row is limited.
CREATE FUNCTION crm_platform_tenant_members(p_account uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT (SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'user_id', m.user_id, 'name', u.full_name, 'email', u.email, 'role', m.role, 'joined_at', m.created_at,
        'last_sign_in_at', seen.at, 'channel_limited', m.role IN ('agent','viewer') AND sc.user_id IS NOT NULL)
        ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'agent' THEN 2 ELSE 3 END, m.created_at, m.user_id), '[]'::jsonb)
      FROM account_memberships m
      LEFT JOIN auth_users u ON u.id = m.user_id
      LEFT JOIN (SELECT se.user_id, max(se.created_at) AS at FROM auth_sessions se WHERE se.account_id = p_account GROUP BY se.user_id) seen
        ON seen.user_id = m.user_id
      LEFT JOIN member_channel_scopes sc ON sc.account_id = m.account_id AND sc.user_id = m.user_id
      WHERE m.account_id = p_account)
  FROM accounts a WHERE a.id = p_account
$$;
REVOKE ALL ON FUNCTION crm_platform_tenant_members(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_tenant_members(uuid) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- Same signature and return type as 20261212000000; every existing field kept.
-- payment_method_on_file: the workspace has a provider subscription in a state the
-- provider reports only after the mandate was authorised (trialing = authenticated,
-- active, past_due, grace); a created-but-unauthorised one is 'incomplete'. No
-- provider id leaves the function. trial: the workspace's billing_trials record.
CREATE OR REPLACE FUNCTION crm_platform_tenant(p_account uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT jsonb_build_object(
    'account_id', a.id, 'name', a.name, 'slug', a.slug, 'created_at', a.created_at, 'owner_email', u.email,
    'owner_user_id', a.owner_user_id, 'owner_name', u.full_name, 'is_demo', a.is_demo,
    'is_main', NOT EXISTS (SELECT 1 FROM accounts o WHERE o.owner_user_id = a.owner_user_id AND (o.created_at, o.id) < (a.created_at, a.id)),
    'payment_method_on_file', COALESCE(s.provider_subscription_id IS NOT NULL AND s.status IN ('trialing','active','past_due','grace'), false),
    'trial', (SELECT jsonb_build_object('started_at', t.started_at, 'ends_at', t.ends_at)
      FROM billing_trials t WHERE t.account_id = a.id ORDER BY t.started_at LIMIT 1),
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
    'deletion_order', (SELECT jsonb_build_object('requested_at', d.requested_at, 'requested_by_email', d.requested_by_email)
      FROM platform_workspace_deletions d WHERE d.account_id = a.id),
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
