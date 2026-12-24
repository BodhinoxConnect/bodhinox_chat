-- Platform console: WhatsApp operator view for a Meta Tech Provider (batch 6).
--
-- Three read-only SECURITY DEFINER functions, EXECUTE for bodhinox_platform only:
--   crm_platform_whatsapp_numbers(status, problem, limit)
--       every WhatsApp number across workspaces: workspace, display phone number,
--       ids, connection state, how it was connected (onboarded_via, from
--       20270128130000_whatsapp_account_status, or an Embedded Signup success audit row for
--       numbers connected before it), Meta's quality / tier / name
--       status, the current health error category and Meta account issue (event
--       name only; meta_account_detail never leaves the function) and whether the
--       number has a problem, plus the WABA's payment method, business verification and
--       account review status (Meta enum values). Never a token, verify token, forms key or message.
--   crm_platform_embedded_signups(failures_only, limit)
--       recent Embedded Signup attempts from audit_logs, only the two
--       whatsapp_number.embedded_signup_* actions, and only fixed metadata keys
--       (attempt, code, step, status, Meta code/subcode/fbtrace_id), each checked
--       against a Meta id / enum pattern so free text can never come out.
--   crm_platform_embedded_signup_week()
--       distinct WABAs first connected through Embedded Signup (a success row with
--       created=true) in the last rolling 7 days: Meta's onboarding limit counts
--       new business customers per rolling 7 days.
--
-- audit_logs has FORCE RLS and no SELECT policy for the migration owner, so the
-- definers could not read it. A new owner-only SELECT policy admits exactly the
-- two Embedded Signup actions: even the definers cannot read any other audit row.
-- "Connected" matches the tenant health view (src/lib/platform/health.ts): status
-- is not 'disconnected' and a token is stored. The account issue mirrors
-- accountIssue() in src/lib/whatsapp/account-issue.ts; keep the two in step.
--
-- Additive: one policy (catalog-only) and three new functions.
SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  EXECUTE format('CREATE POLICY platform_embedded_signup_owner_read ON audit_logs FOR SELECT TO %I USING (action IN (''whatsapp_number.embedded_signup_connected'', ''whatsapp_number.embedded_signup_failed''))', current_user);
END $$; -- additive-exception: catalog-only owner policy (no rewrite or scan); admits the migration owner's definers to the two Embedded Signup actions only

-- ---------------------------------------------------------------- numbers
CREATE FUNCTION crm_platform_whatsapp_numbers(p_status text, p_problem boolean, p_limit integer)
RETURNS TABLE(id uuid, account_id uuid, account_name text, display_name text, display_phone_number text, phone_number_id text,
  waba_id text, status text, connected boolean, connected_via text, quality_rating text, messaging_limit_tier text, name_status text,
  health_error text, health_checked_at timestamptz, account_issue text, account_issue_at timestamptz, connected_at timestamptz,
  payment_method_status text, business_verification_status text, account_review_status text, has_problem boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH es AS (
    SELECT DISTINCT l.resource_id FROM audit_logs l
    WHERE l.action = 'whatsapp_number.embedded_signup_connected' AND l.resource_id IS NOT NULL
  ), n AS (
    SELECT c.id, c.account_id, a.name AS workspace_name, c.display_name, c.display_phone_number, c.phone_number_id, c.waba_id,
      c.status, c.quality_rating, c.messaging_limit_tier, c.name_status, c.health_error, c.health_checked_at, c.connected_at,
      c.meta_account_event_at, c.is_default, c.created_at, c.onboarded_via, c.payment_method_status, c.business_verification_status,
      c.account_review_status,
      (c.status <> 'disconnected' AND c.access_token <> '') AS is_connected,
      (c.health_error_at IS NOT NULL AND (c.health_checked_at IS NULL OR c.health_error_at >= c.health_checked_at)) AS failing,
      CASE WHEN c.meta_account_event IN ('PARTNER_REMOVED', 'PARTNER_APP_UNINSTALLED', 'ACCOUNT_DELETED', 'DISABLED_UPDATE',
            'ACCOUNT_RESTRICTION', 'ACCOUNT_VIOLATION', 'ACCOUNT_OFFBOARDED', 'ACCOUNT_REVIEW_UPDATE', 'ACCOUNT_ALERT', 'PAYMENT_ISSUE')
          AND c.meta_account_event_at IS NOT NULL
          AND NOT (c.meta_account_event = 'DISABLED_UPDATE' AND c.meta_account_detail IS NOT DISTINCT FROM 'REINSTATE')
          AND NOT (c.meta_account_event = 'ACCOUNT_REVIEW_UPDATE' AND c.meta_account_detail IS DISTINCT FROM 'REJECTED')
          AND NOT (c.meta_account_event = 'ACCOUNT_ALERT' AND COALESCE(c.meta_account_detail, '') !~ '^(CRITICAL|WARNING)([^A-Za-z0-9_]|$)')
          AND (c.meta_account_until IS NULL OR c.meta_account_until > now())
          AND (c.connected_at IS NULL OR c.connected_at <= c.meta_account_event_at)
        THEN c.meta_account_event END AS issue
    FROM whatsapp_config c JOIN accounts a ON a.id = c.account_id
  ), r AS (
    SELECT n.*, (NOT n.is_connected OR n.failing OR upper(COALESCE(n.quality_rating, '')) = 'RED' OR n.issue IS NOT NULL) AS problem
    FROM n
  )
  SELECT r.id, r.account_id, r.workspace_name, r.display_name, r.display_phone_number, r.phone_number_id, r.waba_id, r.status,
    r.is_connected,
    CASE WHEN r.onboarded_via = 'embedded_signup' OR EXISTS (SELECT 1 FROM es WHERE es.resource_id = r.id::text) THEN 'embedded_signup' ELSE 'token' END,
    r.quality_rating, r.messaging_limit_tier, r.name_status,
    CASE WHEN r.failing THEN COALESCE(NULLIF(r.health_error, ''), 'health_check_failed') END, r.health_checked_at,
    r.issue, CASE WHEN r.issue IS NOT NULL THEN r.meta_account_event_at END, r.connected_at,
    r.payment_method_status, r.business_verification_status, r.account_review_status, r.problem
  FROM r
  WHERE (COALESCE(p_status, 'all') = 'all' OR (p_status = 'connected' AND r.is_connected) OR (p_status = 'disconnected' AND NOT r.is_connected))
    AND (NOT COALESCE(p_problem, false) OR r.problem)
  ORDER BY r.problem DESC, r.workspace_name, r.account_id, r.is_default DESC, r.created_at, r.id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1001)
$$;
REVOKE ALL ON FUNCTION crm_platform_whatsapp_numbers(text, boolean, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_whatsapp_numbers(text, boolean, integer) TO bodhinox_platform;

-- ---------------------------------------------------------------- sign-up log
CREATE FUNCTION crm_platform_embedded_signups(p_failures_only boolean, p_limit integer)
RETURNS TABLE(id uuid, created_at timestamptz, account_id uuid, account_name text, outcome text, attempt text, code text, step text,
  http_status integer, meta_code text, meta_subcode text, fbtrace_id text, created boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT l.id, l.created_at, l.account_id, a.name,
    CASE WHEN l.action = 'whatsapp_number.embedded_signup_connected' THEN 'connected' ELSE 'failed' END,
    CASE WHEN l.metadata->>'attempt' IN ('connect', 'retry') THEN l.metadata->>'attempt' END,
    CASE WHEN l.metadata->>'code' ~ '^[A-Za-z_]{1,64}$' THEN l.metadata->>'code' END,
    CASE WHEN l.metadata->>'step' ~ '^[a-z_]{1,64}$' THEN l.metadata->>'step' END,
    CASE WHEN l.metadata->>'status' ~ '^[0-9]{3}$' THEN (l.metadata->>'status')::integer END,
    CASE WHEN l.metadata->>'meta_code' ~ '^-?[0-9]{1,12}$' THEN l.metadata->>'meta_code' END,
    CASE WHEN l.metadata->>'meta_subcode' ~ '^-?[0-9]{1,12}$' THEN l.metadata->>'meta_subcode' END,
    CASE WHEN l.metadata->>'fbtrace_id' ~ '^[A-Za-z0-9_-]{1,64}$' THEN l.metadata->>'fbtrace_id' END,
    l.action = 'whatsapp_number.embedded_signup_connected' AND l.metadata->>'created' = 'true'
  FROM audit_logs l LEFT JOIN accounts a ON a.id = l.account_id
  WHERE l.action IN ('whatsapp_number.embedded_signup_connected', 'whatsapp_number.embedded_signup_failed')
    AND (NOT COALESCE(p_failures_only, false) OR l.action = 'whatsapp_number.embedded_signup_failed')
  ORDER BY l.created_at DESC, l.id DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 200)
$$;
REVOKE ALL ON FUNCTION crm_platform_embedded_signups(boolean, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_embedded_signups(boolean, integer) TO bodhinox_platform;

-- ---------------------------------------------------------------- weekly onboarding counter
-- A WABA counts once, in the window of its first Embedded Signup that created a
-- number (a second number of an already onboarded WABA is not a new customer).
-- The WABA comes from the connected number; a number since deleted counts by its id.
CREATE FUNCTION crm_platform_embedded_signup_week() RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT count(*)::integer FROM (
    SELECT COALESCE(NULLIF(c.waba_id, ''), 'number:' || l.resource_id) AS waba, min(l.created_at) AS first_at
    FROM audit_logs l
    LEFT JOIN whatsapp_config c ON c.id = CASE WHEN l.resource_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN l.resource_id::uuid END
    WHERE l.action = 'whatsapp_number.embedded_signup_connected' AND l.metadata->>'created' = 'true'
    GROUP BY 1
  ) w WHERE w.first_at > now() - interval '7 days'
$$;
REVOKE ALL ON FUNCTION crm_platform_embedded_signup_week() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_embedded_signup_week() TO bodhinox_platform;
