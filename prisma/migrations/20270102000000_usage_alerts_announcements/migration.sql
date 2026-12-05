-- Usage alerts and announcements (Features B; docs/billing-limits.md, docs/platform-console.md).
--
-- 1. Usage alerts. A periodic worker sweep (src/lib/billing/usage-alerts.ts, job 'billing.usage_alerts')
--    tells a workspace's owners and admins when it reaches 80% and 100% of a finite limit, through the
--    notification system (new event 'usage_limit', stored as notification type 'billing', so each
--    member's in-app / email digest / push preference applies).
--      usage_alerts                     one row per workspace, limit, threshold and period: the dedupe
--                                       record. period is the IST month for monthly limits (one alert
--                                       per month) and 'current' for the others, which re-arm only after
--                                       usage drops below the threshold (cleared_at) and alert again when
--                                       it rises. Worker role only (RLS by workspace).
--      crm_accounts_with_finite_limits  the workspaces the sweep visits: at least one finite (> 0) limit
--                                       on the plan terms they resolve to or on a live override, or an
--                                       alert still armed (so it can be cleared). The demo workspace is
--                                       never visited. Worker only.
--      crm_platform_near_limits         the console Overview's "Near a limit" list: workspace, limit,
--                                       used and cap of armed alerts. bodhinox_platform only.
-- 2. Announcements. platform_announcements (title <= 80, body <= 300 plain text, optional https link,
--    audience NULL = every plan or a list of plan ids, starts_at, ends_at, dismissible) is written only
--    by the console definers below (super_admin, permission 'announcements'), each with a reason and a
--    platform audit row in the same transaction.
--      crm_workspace_announcements      the caller's workspace (app_account_id()): active announcements
--                                       for the plan it resolves to that the member (app_user_id()) has
--                                       not dismissed. Nothing about other workspaces. bodhinox_app only.
--      announcement_dismissals          per member and workspace, the only thing recorded about readers.
--
-- Additive: new tables and functions, and superset event checks (NOT VALID; every existing row already
-- satisfies them) on the three notification queues. Every console function is SECURITY DEFINER with a
-- pinned search_path, revoked from PUBLIC and executable by its one role.
SET LOCAL lock_timeout = '5s';

-- ------------------------------------------------------------------ notification event 'usage_limit'
ALTER TABLE notification_preferences DROP CONSTRAINT notification_preferences_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_preferences ADD CONSTRAINT notification_preferences_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit')) NOT VALID;

ALTER TABLE notification_email_queue DROP CONSTRAINT notification_email_queue_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_email_queue ADD CONSTRAINT notification_email_queue_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit')) NOT VALID;

-- The push queue's check was written with the table (20261123013000) and never widened: appointment_no_show joins too.
ALTER TABLE notification_push_queue DROP CONSTRAINT notification_push_queue_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_push_queue ADD CONSTRAINT notification_push_queue_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit')) NOT VALID;

-- ------------------------------------------------------------------ usage_alerts
CREATE TABLE usage_alerts (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  limit_key text NOT NULL CHECK (limit_key ~ '^[a-z][a-z0-9_]{1,40}$'),
  threshold smallint NOT NULL CHECK (threshold IN (80, 100)),
  -- 'YYYY-MM' (IST) for monthly limits; 'current' for the others.
  period text NOT NULL CHECK (period ~ '^([0-9]{4}-(0[1-9]|1[0-2])|current)$'),
  limit_value bigint NOT NULL CHECK (limit_value > 0),
  used_value bigint NOT NULL CHECK (used_value >= 0),
  -- When the alert last armed (and the members were told, unless an earlier notice already had).
  notified_at timestamptz NOT NULL DEFAULT now(),
  -- Usage fell below the threshold: the next rise alerts again ('current' rows only).
  cleared_at timestamptz,
  checked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, limit_key, threshold, period)
);
CREATE INDEX usage_alerts_armed_idx ON usage_alerts(checked_at DESC) WHERE cleared_at IS NULL;
ALTER TABLE usage_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_alerts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON usage_alerts FROM PUBLIC;
CREATE POLICY worker_rows ON usage_alerts FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT, UPDATE ON usage_alerts TO bodhinox_worker;

-- ------------------------------------------------------------------ platform_announcements
CREATE TABLE platform_announcements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Plain text, one line; the body may hold line breaks but no other control characters.
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80 AND title !~ '[[:cntrl:]]'),
  body text CHECK (body IS NULL OR (char_length(body) BETWEEN 1 AND 300 AND body !~ '[\x01-\x09\x0b-\x1f\x7f]')),
  link text CHECK (link IS NULL OR (char_length(link) <= 500 AND link ~ '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?([/?#][^[:space:][:cntrl:]]*)?$')),
  -- NULL: every plan; otherwise the plan ids that see it.
  audience text[] CHECK (audience IS NULL OR cardinality(audience) BETWEEN 1 AND 20),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  dismissible boolean NOT NULL DEFAULT true,
  created_by_email text NOT NULL CHECK (char_length(created_by_email) BETWEEN 3 AND 254 AND created_by_email LIKE '%@%'),
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  ended_by_email text CHECK (ended_by_email IS NULL OR (char_length(ended_by_email) BETWEEN 3 AND 254 AND ended_by_email LIKE '%@%')),
  CHECK (ends_at > starts_at)
);
CREATE INDEX platform_announcements_live_idx ON platform_announcements(ends_at) WHERE ended_at IS NULL;
ALTER TABLE platform_announcements ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_announcements FORCE ROW LEVEL SECURITY;
REVOKE ALL ON platform_announcements FROM PUBLIC;

-- ------------------------------------------------------------------ announcement_dismissals
CREATE TABLE announcement_dismissals (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  announcement_id uuid NOT NULL REFERENCES platform_announcements(id) ON DELETE CASCADE,
  dismissed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, user_id, announcement_id),
  FOREIGN KEY (account_id, user_id) REFERENCES account_memberships(account_id, user_id) ON DELETE CASCADE
);
ALTER TABLE announcement_dismissals ENABLE ROW LEVEL SECURITY;
ALTER TABLE announcement_dismissals FORCE ROW LEVEL SECURITY;
REVOKE ALL ON announcement_dismissals FROM PUBLIC;
-- A member reads and writes only their own dismissals in the workspace they are signed in to.
CREATE POLICY own_rows ON announcement_dismissals FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id())
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id());
GRANT SELECT, INSERT ON announcement_dismissals TO bodhinox_app;

-- FORCE RLS binds the definers below too: owner policies on the new tables, and an owner read policy on
-- the existing tables they read where the migration owner has none (a superuser or BYPASSRLS owner, as
-- on Railway, needs none, so nothing is created on an existing table there).
DO $$ BEGIN
  EXECUTE format('CREATE POLICY usage_alerts_owner ON usage_alerts FOR SELECT TO %I USING (true)', current_user);
  EXECUTE format('CREATE POLICY announcements_owner ON platform_announcements FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
  EXECUTE format('CREATE POLICY dismissals_owner ON announcement_dismissals FOR SELECT TO %I USING (true)', current_user);
END $$;
DO $$ DECLARE t text; BEGIN -- additive-exception: read-only owner policies for the definers, as in 20261228000000_platform_console_data; skipped for a superuser owner
  IF (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN RETURN; END IF;
  FOREACH t IN ARRAY ARRAY['accounts','account_subscriptions','plans','plan_versions','account_entitlement_overrides'] LOOP
    IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass('public.' || t) AND c.relrowsecurity)
       AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = t
        AND current_user::name = ANY(p.roles) AND p.cmd IN ('SELECT','ALL')) THEN
      EXECUTE format('CREATE POLICY usage_alerts_owner_read ON %I FOR SELECT TO %I USING (true)', t, current_user);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- The workspaces the usage sweep visits. Plan resolution as getEntitlements (src/lib/billing/
-- entitlements.ts): no subscription -> enterprise; suspended, cancelled or incomplete -> the live free
-- row; otherwise the plan, held to its pinned version. campaign_recipients is per campaign (no total).
CREATE FUNCTION crm_accounts_with_finite_limits() RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH sub AS (
    SELECT a.id,
      CASE WHEN s.account_id IS NULL THEN 'enterprise' WHEN s.status IN ('suspended','cancelled','incomplete') THEN 'free' ELSE s.plan_id END AS plan_id,
      CASE WHEN s.status IN ('suspended','cancelled','incomplete') THEN NULL ELSE s.plan_version_id END AS version_id
    FROM accounts a LEFT JOIN account_subscriptions s ON s.account_id = a.id
    WHERE NOT a.is_demo)
  SELECT sub.id FROM sub
  JOIN plans p ON p.id = sub.plan_id
  LEFT JOIN plan_versions v ON v.id = sub.version_id AND v.plan_id = p.id
  LEFT JOIN account_entitlement_overrides o ON o.account_id = sub.id AND (o.expires_at IS NULL OR o.expires_at > now())
  WHERE EXISTS (SELECT 1 FROM jsonb_each(COALESCE(v.limits, p.limits)) l
      WHERE l.key <> 'campaign_recipients' AND jsonb_typeof(l.value) = 'number' AND (l.value #>> '{}')::numeric > 0)
    OR EXISTS (SELECT 1 FROM jsonb_each(COALESCE(o.limits, '{}'::jsonb)) l
      WHERE l.key <> 'campaign_recipients' AND jsonb_typeof(l.value) = 'number' AND (l.value #>> '{}')::numeric > 0)
  UNION
  SELECT u.account_id FROM usage_alerts u WHERE u.cleared_at IS NULL AND u.period = 'current'
$$;
REVOKE ALL ON FUNCTION crm_accounts_with_finite_limits() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_accounts_with_finite_limits() TO bodhinox_worker;

-- ---------------------------------------------------------------------------
-- Console Overview: armed alerts (this IST month's for monthly limits), the highest threshold per
-- workspace and limit, fullest first, at most 100. Workspace, limit, used and cap only.
CREATE FUNCTION crm_platform_near_limits(p_limit integer) RETURNS TABLE(account_id uuid, workspace_name text, limit_key text,
  used bigint, cap bigint, checked_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT n.* FROM (
    SELECT DISTINCT ON (u.account_id, u.limit_key) u.account_id, a.name AS workspace_name, u.limit_key,
      u.used_value AS used, u.limit_value AS cap, u.checked_at
    FROM usage_alerts u JOIN accounts a ON a.id = u.account_id
    WHERE u.cleared_at IS NULL AND NOT a.is_demo
      AND (u.period = 'current' OR u.period = to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM'))
    ORDER BY u.account_id, u.limit_key, u.threshold DESC) n
  ORDER BY (n.used::numeric / n.cap) DESC, n.workspace_name, n.limit_key
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)
$$;
REVOKE ALL ON FUNCTION crm_platform_near_limits(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_near_limits(integer) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- One announcement as the console shows it.
CREATE FUNCTION crm_platform_announcement_json(a platform_announcements) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public,pg_temp AS $$
  SELECT jsonb_build_object('id', a.id, 'title', a.title, 'body', a.body, 'link', a.link, 'audience', to_jsonb(a.audience),
    'starts_at', a.starts_at, 'ends_at', a.ends_at, 'dismissible', a.dismissible,
    'created_by_email', a.created_by_email, 'created_at', a.created_at, 'ended_at', a.ended_at, 'ended_by_email', a.ended_by_email,
    'status', CASE WHEN a.ended_at IS NOT NULL OR a.ends_at <= now() THEN 'ended' WHEN a.starts_at > now() THEN 'scheduled' ELSE 'active' END)
$$;
REVOKE ALL ON FUNCTION crm_platform_announcement_json(platform_announcements) FROM PUBLIC;

-- Newest first (created_at, id), at most 100.
CREATE FUNCTION crm_platform_announcements(p_limit integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT COALESCE(jsonb_agg(crm_platform_announcement_json(x) ORDER BY x.created_at DESC, x.id DESC), '[]'::jsonb)
  FROM (SELECT * FROM platform_announcements a ORDER BY a.created_at DESC, a.id DESC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)) x
$$;
REVOKE ALL ON FUNCTION crm_platform_announcements(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_announcements(integer) TO bodhinox_platform;

-- Refusals: reason_required (10..500 characters), invalid_announcement (text, link, dates or
-- audience out of bounds), unknown_plan (an audience plan id that does not exist).
CREATE FUNCTION crm_platform_announcement_create(p_admin_email text, p_reason text, p_title text, p_body text, p_link text,
  p_audience text[], p_starts_at timestamptz, p_ends_at timestamptz, p_dismissible boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE reason text := trim(p_reason); email text := lower(trim(p_admin_email)); rec platform_announcements%ROWTYPE;
  audience text[]; starts timestamptz := COALESCE(p_starts_at, now());
BEGIN
  IF reason IS NULL OR char_length(reason) < 10 OR char_length(reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_ends_at IS NULL OR p_ends_at <= now() OR p_ends_at <= starts OR p_ends_at > starts + interval '366 days'
     OR starts > now() + interval '366 days' OR starts < now() - interval '1 day' OR p_dismissible IS NULL THEN
    RAISE EXCEPTION 'invalid_announcement' USING ERRCODE = '22023';
  END IF;
  IF p_audience IS NOT NULL THEN
    SELECT array_agg(DISTINCT x ORDER BY x) INTO audience FROM unnest(p_audience) AS x;
    IF audience IS NULL OR cardinality(audience) > 20 THEN RAISE EXCEPTION 'invalid_announcement' USING ERRCODE = '22023'; END IF;
    IF EXISTS (SELECT 1 FROM unnest(audience) AS x WHERE NOT EXISTS (SELECT 1 FROM plans p WHERE p.id = x)) THEN
      RAISE EXCEPTION 'unknown_plan' USING ERRCODE = '22023';
    END IF;
  END IF;
  BEGIN
    INSERT INTO platform_announcements(title, body, link, audience, starts_at, ends_at, dismissible, created_by_email)
      VALUES (trim(p_title), NULLIF(trim(p_body), ''), NULLIF(trim(p_link), ''), audience, starts, p_ends_at, p_dismissible, email)
      RETURNING * INTO rec;
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION 'invalid_announcement' USING ERRCODE = '22023';
  END;
  INSERT INTO platform_audit_log(admin_email, action, target_ref, reason, detail)
    VALUES (email, 'announcement.created', rec.id::text, left(reason, 1000), jsonb_build_object('announcement_id', rec.id,
      'audience_plan', to_jsonb(rec.audience), 'starts_at', rec.starts_at, 'ends_at', rec.ends_at, 'dismissible', rec.dismissible,
      'has_link', rec.link IS NOT NULL));
  RETURN crm_platform_announcement_json(rec);
END $$;
REVOKE ALL ON FUNCTION crm_platform_announcement_create(text, text, text, text, text, text[], timestamptz, timestamptz, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_announcement_create(text, text, text, text, text, text[], timestamptz, timestamptz, boolean) TO bodhinox_platform;

-- Ends a scheduled or active announcement now. An announcement already ended changes nothing and
-- writes no audit row ('changed': false). unknown_announcement: no such id.
CREATE FUNCTION crm_platform_announcement_end(p_admin_email text, p_reason text, p_id uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE reason text := trim(p_reason); email text := lower(trim(p_admin_email)); rec platform_announcements%ROWTYPE;
BEGIN
  IF reason IS NULL OR char_length(reason) < 10 OR char_length(reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  SELECT * INTO rec FROM platform_announcements a WHERE a.id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_announcement' USING ERRCODE = '22023'; END IF;
  IF rec.ended_at IS NOT NULL OR rec.ends_at <= now() THEN
    RETURN jsonb_build_object('changed', false, 'announcement', crm_platform_announcement_json(rec));
  END IF;
  UPDATE platform_announcements SET ended_at = now(), ended_by_email = email WHERE id = p_id RETURNING * INTO rec;
  INSERT INTO platform_audit_log(admin_email, action, target_ref, reason, detail)
    VALUES (email, 'announcement.ended', rec.id::text, left(reason, 1000), jsonb_build_object('announcement_id', rec.id,
      'starts_at', rec.starts_at, 'ends_at', rec.ends_at));
  RETURN jsonb_build_object('changed', true, 'announcement', crm_platform_announcement_json(rec));
END $$;
REVOKE ALL ON FUNCTION crm_platform_announcement_end(text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_announcement_end(text, text, uuid) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- The signed-in member's workspace (app_account_id(), app_user_id()): live announcements for the plan
-- it resolves to (as getEntitlements), newest first, at most 3, without the ones this member dismissed.
-- Title, body, link and whether it can be dismissed only; nothing about other workspaces or readers.
CREATE FUNCTION crm_workspace_announcements() RETURNS TABLE(id uuid, title text, body text, link text, dismissible boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH me AS (
    SELECT x.account_id, x.user_id,
      CASE WHEN s.account_id IS NULL THEN 'enterprise' WHEN s.status IN ('suspended','cancelled','incomplete') THEN 'free' ELSE s.plan_id END AS plan_id
    FROM (SELECT app_account_id() AS account_id, app_user_id() AS user_id) x
    LEFT JOIN account_subscriptions s ON s.account_id = x.account_id
    WHERE x.account_id IS NOT NULL)
  SELECT a.id, a.title, a.body, a.link, a.dismissible
  FROM platform_announcements a CROSS JOIN me
  WHERE a.ended_at IS NULL AND a.starts_at <= now() AND a.ends_at > now()
    AND (a.audience IS NULL OR me.plan_id = ANY(a.audience))
    AND NOT (a.dismissible AND EXISTS (SELECT 1 FROM announcement_dismissals d
      WHERE d.account_id = me.account_id AND d.user_id = me.user_id AND d.announcement_id = a.id))
  ORDER BY a.starts_at DESC, a.id
  LIMIT 3
$$;
REVOKE ALL ON FUNCTION crm_workspace_announcements() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_workspace_announcements() TO bodhinox_app;
