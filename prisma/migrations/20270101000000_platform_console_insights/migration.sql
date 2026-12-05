-- Platform console insights (docs/platform-console.md; features A).
--
-- Each replaced function starts from its most recent definition (named per function) and keeps all
-- of its earlier behaviour; only the changes listed here are new.
--
-- 1. Workspace state 'legacy': a workspace with no subscription row (legacy, unlimited terms: it
--    resolves to the enterprise row) is its own state, no longer counted as 'free'.
--    crm_platform_subscription_state (same signature) returns it, so the subscribers list, its state
--    filter, the owners' workspaces and crm_platform_overview (states.legacy) all see it.
-- 2. crm_platform_revenue(): Bodhinox's own subscription revenue, never a workspace's customer
--    revenue. Monthly recurring revenue per currency from 'active' subscriptions on a paid plan (not
--    free or enterprise) and the active price row of their plan and interval (a manual row without an
--    interval is priced monthly), normalised to a month (quarter / 3, year / 12); the subscriptions
--    with no matching price are counted as unpriced. The last 30 days: new paid (provider
--    'subscription.activated' events and manual changes into a paid plan), upgrades and downgrades
--    (completed provider plan changes: 'now' = upgrade, 'period_end' = downgrade, as
--    billing_intents.at documents; manual plan changes by plan order) and cancellations (provider
--    'subscription.cancelled' events and manual changes to cancelled), each counted once per
--    workspace. The demo workspace is never counted. prices_set: any active price exists.
-- 3. crm_platform_extend_trial(account, admin, days 7|14, reason 10..500, expected trial end): adds
--    the days to a provider-less trial (from its end, or from now when it already ended) through
--    crm_platform_set_subscription (validated and audited there, same transaction), under the same
--    billing lock. 'trial_not_extendable' when the workspace is not on a trial or its trial is billed
--    by the provider; 'stale_version' when the trial end is no longer the one the admin saw (a second
--    click never extends twice).
-- 4. platform_workspace_notes: private staff notes about a workspace (author email, body 1..2000
--    characters, created_at). FORCE RLS with only the owner policy and no grants: read and written
--    through crm_platform_notes(account), crm_platform_note_add(account, admin, body) and
--    crm_platform_note_delete(note, admin) (the author only). Added and deleted notes are recorded in
--    the platform audit trail with the note id and length, never the text, and are not written to
--    the workspace's own audit log (the notes are Bodhinox's, not the workspace's). Removed with the
--    workspace (ON DELETE CASCADE).
-- 5. crm_platform_audit_entries(account, cursor_at, cursor_id, limit): crm_platform_audit_list (the
--    4-argument keyset version of 20261231000000_platform_console_durability, kept) plus the target
--    workspace's name (null once it was deleted).
-- 6. platform_job_dismissals and crm_platform_dismiss_job(job, admin, reason 3..500): an
--    acknowledgement of one failure of a failed job (who, when, reason, the failure's time). The job
--    is never changed or deleted; requeue still works, and a later failure of the same job is shown
--    again. Refused for a job whose send outcome is uncertain ('needs_reconciliation': reconcile it).
--    Returns 'dismissed', 'already_dismissed', 'not_found', 'not_failed' or 'needs_reconciliation';
--    audited ('job.dismissed'). crm_platform_failed_jobs(limit, include_dismissed) (the 1-argument
--    version of 20261116010200_platform_job_requeue is kept): the same rows plus the dismissal,
--    dismissed ones only when asked.
--
-- Every new function is SECURITY DEFINER with a pinned search_path, revoked from PUBLIC and
-- executable by bodhinox_platform only. Additive.
SET LOCAL lock_timeout = '5s';

-- FORCE RLS binds the definer too: an owner read policy on billing_events, created only where the
-- migration owner has none (a superuser or BYPASSRLS owner needs none).
DO $$ BEGIN -- additive-exception: read-only owner policy for the platform console definers, as in 20261228000000_platform_console_data; skipped for a superuser owner
  IF (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'billing_events'
      AND current_user::name = ANY(p.roles) AND p.cmd IN ('SELECT','ALL')) THEN
    EXECUTE format('CREATE POLICY platform_owner_read ON billing_events FOR SELECT TO %I USING (true)', current_user);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- From 20261209000000_platform_overview_subscriptions, plus item 1 above.
CREATE OR REPLACE FUNCTION crm_platform_subscription_state(p_has_row boolean, p_status text, p_plan text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
  SELECT CASE WHEN NOT p_has_row THEN 'legacy'
    WHEN p_status = 'trialing' THEN 'trial'
    WHEN p_status IN ('past_due','grace') THEN 'past_due'
    WHEN p_status = 'suspended' THEN 'billing_suspended'
    WHEN p_status IN ('cancelled','incomplete') THEN 'cancelled'
    WHEN p_plan = 'free' THEN 'free'
    ELSE 'paid' END
$$;
REVOKE ALL ON FUNCTION crm_platform_subscription_state(boolean, text, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- From 20261211000000_demo_workspace (same signature and shape), plus states.legacy.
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
      'free', count(*) FILTER (WHERE w.state = 'free'),
      'legacy', count(*) FILTER (WHERE w.state = 'legacy')),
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

-- ---------------------------------------------------------------------------
-- Item 2. Amounts in minor units per currency; counts of workspaces.
CREATE FUNCTION crm_platform_revenue() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH since AS (SELECT now() - interval '30 days' AS at),
  paid AS (
    SELECT s.account_id, s.plan_id, COALESCE(s."interval", 'month') AS iv
    FROM account_subscriptions s JOIN accounts a ON a.id = s.account_id
    WHERE NOT a.is_demo AND s.status = 'active' AND s.plan_id NOT IN ('free','enterprise')),
  price AS (
    SELECT DISTINCT ON (p.plan, p."interval") p.plan, p."interval" AS iv, p.currency, p.amount_minor
    FROM plan_prices p WHERE p.active
    ORDER BY p.plan, p."interval", (p.currency = 'INR') DESC, p.currency, p.provider),
  priced AS (
    SELECT pr.currency, round(pr.amount_minor::numeric / CASE paid.iv WHEN 'year' THEN 12 WHEN 'quarter' THEN 3 ELSE 1 END) AS monthly
    FROM paid JOIN price pr ON pr.plan = paid.plan_id AND pr.iv = paid.iv),
  -- Manual changes of the last 30 days (before / after snapshots of crm_platform_set_subscription).
  manual AS (
    SELECT l.target_account_id AS account_id, l.detail -> 'before' AS b, l.detail -> 'after' AS af
    FROM platform_audit_log l CROSS JOIN since
    WHERE l.action = 'subscription.admin_changed' AND l.created_at > since.at AND l.target_account_id IS NOT NULL),
  manual_kind AS (
    SELECT m.account_id,
      (m.af ->> 'status' = 'active' AND m.af ->> 'plan_id' NOT IN ('free','enterprise')
        AND NOT COALESCE(m.b ->> 'status' = 'active' AND m.b ->> 'plan_id' NOT IN ('free','enterprise'), false)) AS new_paid,
      (m.af ->> 'status' = 'cancelled' AND m.b ->> 'status' IS DISTINCT FROM 'cancelled') AS cancelled,
      CASE WHEN m.b ->> 'status' IN ('trialing','active','past_due','grace') AND m.af ->> 'status' IN ('trialing','active','past_due','grace')
        AND m.b ->> 'plan_id' <> m.af ->> 'plan_id' THEN CASE WHEN pa.sort > pb.sort THEN 1 WHEN pa.sort < pb.sort THEN -1 END END AS direction
    FROM manual m
    LEFT JOIN plans pb ON pb.id = m.b ->> 'plan_id'
    LEFT JOIN plans pa ON pa.id = m.af ->> 'plan_id'),
  events AS (
    SELECT e.account_id, e.type FROM billing_events e CROSS JOIN since
    WHERE e.received_at > since.at AND e.account_id IS NOT NULL AND e.processed_at IS NOT NULL
      AND e.type IN ('subscription.activated','subscription.cancelled')),
  changes AS (
    SELECT i.account_id, i.at FROM billing_intents i CROSS JOIN since
    WHERE i.kind = 'change_plan' AND i.status = 'completed' AND i.updated_at > since.at),
  moves AS (
    SELECT account_id, 'new_paid' AS kind FROM manual_kind WHERE new_paid
    UNION SELECT account_id, 'cancelled' FROM manual_kind WHERE cancelled
    UNION SELECT account_id, 'upgrade' FROM manual_kind WHERE direction > 0
    UNION SELECT account_id, 'downgrade' FROM manual_kind WHERE direction < 0
    UNION SELECT account_id, CASE type WHEN 'subscription.activated' THEN 'new_paid' ELSE 'cancelled' END FROM events
    UNION SELECT account_id, CASE at WHEN 'now' THEN 'upgrade' ELSE 'downgrade' END FROM changes),
  counted AS (
    SELECT m.kind, count(DISTINCT m.account_id) AS n FROM moves m JOIN accounts a ON a.id = m.account_id
    WHERE NOT a.is_demo GROUP BY m.kind)
  SELECT jsonb_build_object(
    'prices_set', EXISTS (SELECT 1 FROM plan_prices p WHERE p.active),
    'mrr_minor', (SELECT COALESCE(jsonb_object_agg(x.currency, x.total), '{}'::jsonb)
      FROM (SELECT priced.currency, sum(priced.monthly)::bigint AS total FROM priced GROUP BY priced.currency) x),
    'paid_subscriptions', (SELECT count(*) FROM paid),
    'unpriced', (SELECT count(*) FROM paid WHERE NOT EXISTS (SELECT 1 FROM price pr WHERE pr.plan = paid.plan_id AND pr.iv = paid.iv)),
    'new_paid_30d', COALESCE((SELECT n FROM counted WHERE kind = 'new_paid'), 0),
    'upgrades_30d', COALESCE((SELECT n FROM counted WHERE kind = 'upgrade'), 0),
    'downgrades_30d', COALESCE((SELECT n FROM counted WHERE kind = 'downgrade'), 0),
    'cancellations_30d', COALESCE((SELECT n FROM counted WHERE kind = 'cancelled'), 0))
$$;
REVOKE ALL ON FUNCTION crm_platform_revenue() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_revenue() TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- Item 3. The billing lock is taken here and again (re-entrantly) by crm_platform_set_subscription.
CREATE FUNCTION crm_platform_extend_trial(p_account uuid, p_admin_email text, p_days integer, p_reason text, p_expected_trial_ends_at timestamptz)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE cur account_subscriptions%ROWTYPE; v_reason text := btrim(p_reason);
BEGIN
  IF v_reason IS NULL OR char_length(v_reason) < 10 OR char_length(v_reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF p_days IS NULL OR p_days NOT IN (7, 14) THEN RAISE EXCEPTION 'invalid_duration' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = p_account) THEN RAISE EXCEPTION 'unknown_account' USING ERRCODE = '22023'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('billing:' || p_account::text));
  SELECT * INTO cur FROM account_subscriptions s WHERE s.account_id = p_account FOR UPDATE;
  IF NOT FOUND OR cur.status <> 'trialing' OR cur.provider_subscription_id IS NOT NULL OR cur.trial_ends_at IS NULL THEN
    RAISE EXCEPTION 'trial_not_extendable' USING ERRCODE = '22023';
  END IF;
  -- Compared at millisecond precision: the console sees the time as a JavaScript date.
  IF date_trunc('milliseconds', cur.trial_ends_at) IS DISTINCT FROM date_trunc('milliseconds', p_expected_trial_ends_at) THEN RAISE EXCEPTION 'stale_version' USING ERRCODE = '40001'; END IF;
  RETURN crm_platform_set_subscription(p_account, p_admin_email, v_reason, cur.plan_id, 'trialing',
    GREATEST(cur.trial_ends_at, now()) + make_interval(days => p_days), cur.current_period_end, NULL, NULL, NULL, NULL, false);
END $$;
REVOKE ALL ON FUNCTION crm_platform_extend_trial(uuid, text, integer, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_extend_trial(uuid, text, integer, text, timestamptz) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- Item 4.
CREATE TABLE platform_workspace_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  author_email text NOT NULL CHECK (char_length(author_email) BETWEEN 3 AND 254 AND author_email LIKE '%@%' AND author_email = lower(btrim(author_email))),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX platform_workspace_notes_account_idx ON platform_workspace_notes (account_id, created_at DESC, id DESC);
ALTER TABLE platform_workspace_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_workspace_notes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON platform_workspace_notes FROM PUBLIC;
DO $$ BEGIN
  EXECUTE format('CREATE POLICY platform_workspace_notes_owner ON platform_workspace_notes FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- Newest first, at most 200.
CREATE FUNCTION crm_platform_notes(p_account uuid)
RETURNS TABLE(id uuid, author_email text, body text, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT n.id, n.author_email, n.body, n.created_at FROM platform_workspace_notes n
  WHERE n.account_id = p_account ORDER BY n.created_at DESC, n.id DESC LIMIT 200
$$;
REVOKE ALL ON FUNCTION crm_platform_notes(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_notes(uuid) TO bodhinox_platform;

CREATE FUNCTION crm_platform_note_add(p_account uuid, p_admin_email text, p_body text)
RETURNS TABLE(id uuid, author_email text, body text, created_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
#variable_conflict use_column
DECLARE v_actor text := lower(btrim(p_admin_email)); v_body text := btrim(p_body); v_note platform_workspace_notes%ROWTYPE;
BEGIN
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF v_body IS NULL OR char_length(v_body) < 1 OR char_length(v_body) > 2000 THEN RAISE EXCEPTION 'note_required' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = p_account) THEN RAISE EXCEPTION 'unknown_account' USING ERRCODE = '22023'; END IF;
  INSERT INTO platform_workspace_notes(account_id, author_email, body) VALUES (p_account, v_actor, v_body) RETURNING * INTO v_note;
  -- The platform trail only: the note is Bodhinox's, not the workspace's, and its text stays out of the trail.
  INSERT INTO platform_audit_log(admin_email, action, target_account_id, target_ref, detail)
    VALUES (v_actor, 'note.added', p_account, v_note.id::text, jsonb_build_object('length', char_length(v_body)));
  RETURN QUERY SELECT v_note.id, v_note.author_email, v_note.body, v_note.created_at;
END $$;
REVOKE ALL ON FUNCTION crm_platform_note_add(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_note_add(uuid, text, text) TO bodhinox_platform;

-- False when the note does not exist or another admin wrote it.
CREATE FUNCTION crm_platform_note_delete(p_note uuid, p_admin_email text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_actor text := lower(btrim(p_admin_email)); v_note platform_workspace_notes%ROWTYPE;
BEGIN
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  DELETE FROM platform_workspace_notes n WHERE n.id = p_note AND n.author_email = v_actor RETURNING * INTO v_note;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO platform_audit_log(admin_email, action, target_account_id, target_ref, detail)
    VALUES (v_actor, 'note.deleted', v_note.account_id, v_note.id::text, jsonb_build_object('length', char_length(v_note.body)));
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION crm_platform_note_delete(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_note_delete(uuid, text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- Item 5. From crm_platform_audit_list(uuid, timestamptz, uuid, integer) of 20261231000000_platform_console_durability.
CREATE FUNCTION crm_platform_audit_entries(p_account uuid, p_cursor_at timestamptz, p_cursor_id uuid, p_limit integer)
RETURNS TABLE(id uuid, admin_email text, action text, target_account_id uuid, account_name text, target_ref text, reason text, detail jsonb,
  created_at timestamptz, cursor_at text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT p.id, p.admin_email, p.action, p.target_account_id, a.name, p.target_ref, p.reason, p.detail, p.created_at,
    to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  FROM platform_audit_log p
  LEFT JOIN accounts a ON a.id = p.target_account_id
  WHERE (p_account IS NULL OR p.target_account_id = p_account)
    AND (p_cursor_at IS NULL OR (p.created_at, p.id) < (p_cursor_at, COALESCE(p_cursor_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)))
  ORDER BY p.created_at DESC, p.id DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)
$$;
REVOKE ALL ON FUNCTION crm_platform_audit_entries(uuid, timestamptz, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_audit_entries(uuid, timestamptz, uuid, integer) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- Item 6. One row per dismissed failure (job id and the job's updated_at when it failed).
CREATE TABLE platform_job_dismissals (
  job_id uuid NOT NULL,
  job_failed_at timestamptz NOT NULL,
  dismissed_by_email text NOT NULL CHECK (char_length(dismissed_by_email) BETWEEN 3 AND 254 AND dismissed_by_email LIKE '%@%'),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, job_failed_at)
);
ALTER TABLE platform_job_dismissals ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_job_dismissals FORCE ROW LEVEL SECURITY;
REVOKE ALL ON platform_job_dismissals FROM PUBLIC;
DO $$ BEGIN
  EXECUTE format('CREATE POLICY platform_job_dismissals_owner ON platform_job_dismissals FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

CREATE FUNCTION crm_platform_dismiss_job(p_job uuid, p_admin_email text, p_reason text)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE target jobs%ROWTYPE; v_reason text := btrim(p_reason); v_actor text := lower(btrim(p_admin_email)); added integer;
BEGIN
  IF v_reason IS NULL OR char_length(v_reason) < 3 OR char_length(v_reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  -- Locked like a requeue, so a dismissal and a requeue of the same job never interleave.
  SELECT * INTO target FROM jobs WHERE jobs.id = p_job FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF target.status <> 'failed' THEN RETURN 'not_failed'; END IF;
  IF target.last_error = 'Provider send outcome requires reconciliation' THEN RETURN 'needs_reconciliation'; END IF;
  INSERT INTO platform_job_dismissals(job_id, job_failed_at, dismissed_by_email, reason)
    VALUES (p_job, target.updated_at, v_actor, v_reason) ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS added = ROW_COUNT;
  IF added = 0 THEN RETURN 'already_dismissed'; END IF;
  PERFORM crm_platform_audit(v_actor, 'job.dismissed', target.tenant_id, p_job::text, v_reason,
    jsonb_build_object('type', target.type, 'attempts', target.attempts));
  RETURN 'dismissed';
END $$;
REVOKE ALL ON FUNCTION crm_platform_dismiss_job(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_dismiss_job(uuid, text, text) TO bodhinox_platform;

-- From crm_platform_failed_jobs(integer) of 20261116010200_platform_job_requeue (kept), plus the dismissal.
CREATE FUNCTION crm_platform_failed_jobs(p_limit integer, p_include_dismissed boolean)
RETURNS TABLE(id uuid, type text, account_id uuid, account_name text, attempts integer, max_attempts integer,
  needs_reconciliation boolean, failed_at timestamptz, dismissed_at timestamptz, dismissed_by_email text, dismiss_reason text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT j.id, j.type, j.tenant_id, a.name, j.attempts, j.max_attempts,
    COALESCE(j.last_error = 'Provider send outcome requires reconciliation', false), j.updated_at,
    d.created_at, d.dismissed_by_email, d.reason
  FROM jobs j
  LEFT JOIN accounts a ON a.id = j.tenant_id
  LEFT JOIN platform_job_dismissals d ON d.job_id = j.id AND d.job_failed_at = j.updated_at
  WHERE j.status = 'failed' AND j.updated_at > now() - interval '7 days'
    AND (COALESCE(p_include_dismissed, false) OR d.job_id IS NULL)
  ORDER BY j.updated_at DESC, j.id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
$$;
REVOKE ALL ON FUNCTION crm_platform_failed_jobs(integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_failed_jobs(integer, boolean) TO bodhinox_platform;
