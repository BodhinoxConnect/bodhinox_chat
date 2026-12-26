-- ca1-d: what the phone company says about our calls (AI calling, off by default). Two new tables, four functions and one read-only
-- policy on voice_call_metrics; nothing else existing changes.
--
-- voice_webhook_receipts: one row per ended call the phone company reported, from its call records or its signed webhook. No
--   account_id: the workspace is not known when the row is written, so only the worker role gets in. line_id and call_id have no
--   foreign key: a stale id is harmless, because every read goes through the line or the call again. caller_number is needed only for
--   matching, and a CHECK forces it to be cleared when the receipt is finished.
-- voice_provider_checks: how far the call records were read (read_to). "The phone company has no such call" means nothing beyond it.
--   deep_at is the last finished hourly look back over 24 hours, deep_to the place where an unfinished one goes on.
--
-- crm_voice_line_for_provider(number, time): the workspace that held a number at that time, for the worker. More than one row means
--   ambiguous. It reads voice_lines through ca1-a's voice_line_lookup_owner policy.
-- crm_ops_voice(): one row of numbers for the operations alert. crm_platform_voice_summary() and crm_platform_voice_problems(limit): the
--   console's Voice health page. Ids, codes and counts only: never a number, a contact, a spoken word or a token.
-- The confirmation rule in the last three is the one in src/lib/voice/confirmation.ts; change them together (a database test compares).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411211000_voice_line_status.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE voice_webhook_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL DEFAULT 'plivo' CHECK (provider IN ('plivo')),
  source text NOT NULL CHECK (source IN ('webhook', 'record')),
  dedupe_key text NOT NULL UNIQUE CHECK (dedupe_key ~ '^[0-9a-f]{64}$'),
  call_uuid text NOT NULL CHECK (call_uuid ~ '^[A-Za-z0-9-]{8,64}$'),
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  line_number text CHECK (line_number ~ '^[1-9][0-9]{7,14}$'),
  caller_number text CHECK (caller_number ~ '^[0-9]{5,15}$'),
  initiated_at timestamptz NOT NULL,
  answered_at timestamptz,
  ended_at timestamptz NOT NULL,
  duration_seconds integer CHECK (duration_seconds BETWEEN 0 AND 86400),
  hangup_code integer CHECK (hangup_code BETWEEN 0 AND 99999),
  hangup_source text CHECK (hangup_source ~ '^[a-z_]{1,20}$'),
  outcome text NOT NULL DEFAULT 'waiting' CHECK (outcome IN
    ('waiting', 'matched', 'disagrees', 'duration_gap', 'unseen', 'ambiguous', 'no_line', 'not_active', 'outbound', 'erased')),
  row_expected boolean,
  looks smallint NOT NULL DEFAULT 0 CHECK (looks BETWEEN 0 AND 5),
  line_id uuid,
  call_id uuid,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  CONSTRAINT voice_webhook_receipts_finished_check CHECK ((outcome = 'waiting') = (processed_at IS NULL)),
  CONSTRAINT voice_webhook_receipts_caller_check CHECK (processed_at IS NULL OR caller_number IS NULL)
);
CREATE INDEX voice_webhook_receipts_received_idx ON voice_webhook_receipts (received_at);
CREATE INDEX voice_webhook_receipts_call_idx ON voice_webhook_receipts (call_uuid);
ALTER TABLE voice_webhook_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_webhook_receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_webhook_receipts FROM PUBLIC;
CREATE POLICY worker_rows ON voice_webhook_receipts FOR ALL TO bodhinox_worker
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON voice_webhook_receipts TO bodhinox_worker;

CREATE TABLE voice_provider_checks (
  provider text PRIMARY KEY CHECK (provider IN ('plivo')),
  read_to timestamptz,
  last_ok_at timestamptz,
  last_error text CHECK (last_error ~ '^[a-z_]{1,40}$'),
  last_error_at timestamptz,
  deep_at timestamptz,
  deep_to timestamptz
);
ALTER TABLE voice_provider_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_provider_checks FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_provider_checks FROM PUBLIC;
CREATE POLICY worker_rows ON voice_provider_checks FOR ALL TO bodhinox_worker
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON voice_provider_checks TO bodhinox_worker;

-- FORCE RLS binds the owner of the functions below too: without these read-only policies they would silently count nothing. Skipped
-- when the owner bypasses RLS anyway.
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY voice_webhook_receipts_owner ON voice_webhook_receipts FOR SELECT TO %I USING (true)', current_user);
    EXECUTE format('CREATE POLICY voice_provider_checks_owner ON voice_provider_checks FOR SELECT TO %I USING (true)', current_user);
  END IF;
END $$;
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY voice_call_metrics_owner ON voice_call_metrics FOR SELECT TO %I USING (true)', current_user);
  END IF;
END $$; -- additive-exception: catalog-only owner read policy (no rewrite or scan) on a table that is still almost empty; lets the console's summary read reply times

CREATE FUNCTION crm_voice_line_for_provider(p_phone_number text, p_at timestamptz)
RETURNS TABLE (account_id uuid, line_id uuid, line_status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT l.account_id, l.id, CASE WHEN l.deleted_at IS NOT NULL AND l.status <> 'pending' THEN 'removed' ELSE l.status END FROM voice_lines l
  WHERE l.phone_number = p_phone_number AND l.created_at <= p_at
    AND (l.deleted_at IS NULL OR l.deleted_at >= p_at)
$$;
REVOKE ALL ON FUNCTION crm_voice_line_for_provider(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_voice_line_for_provider(text, timestamptz) TO bodhinox_worker;

-- One row. read_to_age_s is NULL when no call record was ever read. Calls are read per workspace that has (or had) a line, through
-- voice_calls_account_started_idx; stuck calls through the small index of live calls, so browser tests count too.
-- unconfirmed_1h: a call becomes "not confirmed" 15 minutes after its end, so the last hour is an end 15 to 75 minutes ago.
-- stuck: still open 5 minutes after the time crm_accounts_for_voice_sweep() uses.
CREATE FUNCTION crm_ops_voice()
RETURNS TABLE (active_lines integer, read_to_age_s double precision, unconfirmed_1h integer, unseen_1h integer,
  india_block_1h integer, busy_1h integer, stuck integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH calls AS (
    SELECT c.channel, c.started_at, c.ended_at, c.end_reason, c.provider_confirmed_at
    FROM (SELECT DISTINCT l.account_id FROM voice_lines l) w
    CROSS JOIN LATERAL (SELECT * FROM voice_calls x WHERE x.account_id = w.account_id AND x.started_at > now() - interval '1 day') c
  ), checked AS (
    SELECT (SELECT p.read_to FROM voice_provider_checks p WHERE p.provider = 'plivo') AS read_to
  )
  SELECT
    (SELECT count(*)::integer FROM voice_lines l WHERE l.status = 'active' AND l.deleted_at IS NULL),
    (SELECT extract(epoch FROM now() - k.read_to)::double precision FROM checked k),
    (SELECT count(*)::integer FROM calls c, checked k
      WHERE c.channel = 'pstn' AND c.provider_confirmed_at IS NULL
        AND c.ended_at <= now() - interval '15 minutes' AND c.ended_at > now() - interval '75 minutes'
        AND k.read_to - interval '5 minutes' >= c.ended_at),
    (SELECT count(DISTINCT r.call_uuid)::integer FROM voice_webhook_receipts r
      WHERE r.received_at > now() - interval '2 days' AND r.processed_at > now() - interval '1 hour'
        AND r.outcome = 'unseen' AND r.row_expected),
    (SELECT count(DISTINCT r.call_uuid)::integer FROM voice_webhook_receipts r
      WHERE r.received_at > now() - interval '1 hour' AND r.hangup_code = 4590 AND r.line_id IS NOT NULL),
    (SELECT count(*)::integer FROM calls c
      WHERE c.channel <> 'web_test' AND c.end_reason = 'platform_busy' AND c.started_at > now() - interval '1 hour'),
    (SELECT count(*)::integer FROM voice_calls c
      WHERE c.status IN ('ringing', 'dialing', 'in_progress')
        AND ((c.status = 'ringing' AND c.started_at < now() - interval '390 seconds')
          OR (c.status = 'dialing' AND c.started_at < now() - interval '480 seconds')
          OR (c.status = 'in_progress' AND c.answered_at < now() - make_interval(secs => c.max_call_seconds + 600))))
$$;
REVOKE ALL ON FUNCTION crm_ops_voice() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_ops_voice() TO bodhinox_platform, bodhinox_worker;

-- One JSON object:
--   read_to, last_ok_at, last_error, last_error_at, last_webhook_at    how well we hear from the phone company (null = never)
--   lines {pending, active, paused}, live_calls
--   last_24h, last_7d: calls by result (completed, missed, failed, unknown), phone calls by confirmation
--     (confirmed, not_confirmed, cannot_check; those still waiting are in none), unseen_expected, unseen_other, ambiguous,
--     settled_late, disagrees, duration_gap, busy (platform_busy or workspace_busy, browser tests left out), india_block
--   reply_7d {calls, p50_ms, p95_ms}, answered phone calls: the middle value over calls, not over all replies
CREATE FUNCTION crm_platform_voice_summary() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH checked AS (
    SELECT p.read_to, p.last_ok_at, p.last_error, p.last_error_at FROM voice_provider_checks p WHERE p.provider = 'plivo'
  ), calls AS (
    SELECT c.account_id, c.id, c.channel, c.status, c.started_at, c.answered_at, c.end_reason,
      CASE WHEN c.channel <> 'pstn' THEN 'not_needed'
        WHEN c.provider_confirmed_at IS NOT NULL THEN 'confirmed'
        WHEN c.ended_at IS NULL OR c.ended_at > now() - interval '15 minutes' THEN 'waiting'
        WHEN COALESCE((SELECT k.read_to FROM checked k) - interval '5 minutes' < c.ended_at, true) THEN 'cannot_check'
        ELSE 'not_confirmed' END AS confirmation,
      EXISTS (SELECT 1 FROM voice_call_events e WHERE e.account_id = c.account_id AND e.call_id = c.id AND e.source = 'sweep' AND e.applied)
        AND EXISTS (SELECT 1 FROM voice_call_events e WHERE e.account_id = c.account_id AND e.call_id = c.id AND e.source = 'provider' AND e.applied)
        AS settled_late
    FROM accounts w
    CROSS JOIN LATERAL (SELECT * FROM voice_calls x WHERE x.account_id = w.id AND x.started_at > now() - interval '7 days') c
  ), receipts AS (
    SELECT r.call_uuid, r.outcome, r.row_expected, r.hangup_code, r.line_id, r.initiated_at FROM voice_webhook_receipts r
    WHERE r.received_at > now() - interval '7 days'
  ), windows AS (
    SELECT v.name, (SELECT jsonb_build_object(
        'completed', count(*) FILTER (WHERE c.status = 'completed'), 'missed', count(*) FILTER (WHERE c.status = 'missed'),
        'failed', count(*) FILTER (WHERE c.status = 'failed'), 'unknown', count(*) FILTER (WHERE c.status = 'unknown'),
        'confirmed', count(*) FILTER (WHERE c.confirmation = 'confirmed'),
        'not_confirmed', count(*) FILTER (WHERE c.confirmation = 'not_confirmed'),
        'cannot_check', count(*) FILTER (WHERE c.confirmation = 'cannot_check'),
        'settled_late', count(*) FILTER (WHERE c.settled_late),
        'busy', count(*) FILTER (WHERE c.channel <> 'web_test' AND c.end_reason IN ('platform_busy', 'workspace_busy')))
      FROM calls c WHERE c.started_at > now() - v.span)
      || (SELECT jsonb_build_object(
        'unseen_expected', count(DISTINCT r.call_uuid) FILTER (WHERE r.outcome = 'unseen' AND r.row_expected),
        'unseen_other', count(DISTINCT r.call_uuid) FILTER (WHERE r.outcome = 'unseen' AND r.row_expected IS NOT TRUE),
        'ambiguous', count(DISTINCT r.call_uuid) FILTER (WHERE r.outcome = 'ambiguous'),
        'disagrees', count(DISTINCT r.call_uuid) FILTER (WHERE r.outcome = 'disagrees'),
        'duration_gap', count(DISTINCT r.call_uuid) FILTER (WHERE r.outcome = 'duration_gap'),
        'india_block', count(DISTINCT r.call_uuid) FILTER (WHERE r.hangup_code = 4590 AND r.line_id IS NOT NULL))
      FROM receipts r WHERE r.initiated_at > now() - v.span) AS counts
    FROM (VALUES ('last_24h', interval '24 hours'), ('last_7d', interval '7 days')) v(name, span)
  )
  SELECT jsonb_build_object(
    'read_to', (SELECT k.read_to FROM checked k), 'last_ok_at', (SELECT k.last_ok_at FROM checked k),
    'last_error', (SELECT k.last_error FROM checked k), 'last_error_at', (SELECT k.last_error_at FROM checked k),
    'last_webhook_at', (SELECT max(r.received_at) FROM voice_webhook_receipts r WHERE r.source = 'webhook'),
    'lines', (SELECT jsonb_build_object('pending', count(*) FILTER (WHERE l.status = 'pending'),
        'active', count(*) FILTER (WHERE l.status = 'active'), 'paused', count(*) FILTER (WHERE l.status = 'paused'))
      FROM voice_lines l WHERE l.deleted_at IS NULL),
    'live_calls', (SELECT count(*) FROM voice_calls c WHERE c.status IN ('ringing', 'dialing', 'in_progress')),
    'last_24h', (SELECT w.counts FROM windows w WHERE w.name = 'last_24h'),
    'last_7d', (SELECT w.counts FROM windows w WHERE w.name = 'last_7d'),
    'reply_7d', (SELECT jsonb_build_object('calls', count(*),
        'p50_ms', round(percentile_cont(0.5) WITHIN GROUP (ORDER BY m.reply_p50_ms)),
        'p95_ms', round(percentile_cont(0.5) WITHIN GROUP (ORDER BY m.reply_p95_ms)))
      FROM calls c JOIN voice_call_metrics m ON m.account_id = c.account_id AND m.call_id = c.id
      WHERE c.channel = 'pstn' AND c.answered_at IS NOT NULL AND m.reply_p50_ms IS NOT NULL))
$$;
REVOKE ALL ON FUNCTION crm_platform_voice_summary() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_summary() TO bodhinox_platform;

-- Problems of the last 30 days (as long as receipts are kept), newest first, at most 100. kind: not_confirmed, unknown, busy (from our
-- calls); unseen, ambiguous, disagrees, duration_gap, india_block (from the phone company's word). call_id is ours, call_uuid the phone
-- company's. provider_code, call_uuid, answered and row_expected come from its report and are null for a problem of our own call. A call
-- can be listed under two kinds, but once per kind when a record and a webhook both arrived.
CREATE FUNCTION crm_platform_voice_problems(p_limit integer)
RETURNS TABLE (at timestamptz, account_id uuid, account_name text, kind text, provider_code integer, call_status text, call_id uuid,
  call_uuid text, answered boolean, row_expected boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH checked AS (
    SELECT (SELECT p.read_to FROM voice_provider_checks p WHERE p.provider = 'plivo') - interval '5 minutes' AS checked_to
  ), problems AS (
    SELECT c.started_at AS happened_at, c.account_id, k.kind, NULL::integer AS provider_code, c.status AS call_status, c.id AS call_id,
      NULL::text AS call_uuid, NULL::boolean AS answered, NULL::boolean AS row_expected
    FROM accounts w
    CROSS JOIN LATERAL (SELECT * FROM voice_calls x WHERE x.account_id = w.id AND x.started_at > now() - interval '30 days') c
    CROSS JOIN LATERAL (
      SELECT 'not_confirmed' AS kind FROM checked t WHERE c.channel = 'pstn' AND c.provider_confirmed_at IS NULL
        AND c.ended_at <= now() - interval '15 minutes' AND t.checked_to >= c.ended_at
      UNION ALL SELECT 'unknown' WHERE c.status = 'unknown'
      UNION ALL SELECT 'busy' WHERE c.channel <> 'web_test' AND c.end_reason IN ('platform_busy', 'workspace_busy')) k
    UNION ALL
    SELECT r.initiated_at, l.account_id, r.kind, r.hangup_code, c.status, c.id, r.call_uuid,
      r.answered_at IS NOT NULL OR COALESCE(r.duration_seconds, 0) > 0, r.row_expected
    FROM (
      SELECT DISTINCT ON (x.call_uuid, k.kind) x.*, k.kind FROM voice_webhook_receipts x
      CROSS JOIN LATERAL (
        SELECT x.outcome AS kind WHERE x.outcome IN ('unseen', 'ambiguous', 'disagrees', 'duration_gap')
        UNION ALL SELECT 'india_block' WHERE x.hangup_code = 4590 AND x.line_id IS NOT NULL) k
      WHERE x.received_at > now() - interval '30 days' AND x.initiated_at > now() - interval '30 days'
      ORDER BY x.call_uuid, k.kind, x.received_at) r
    LEFT JOIN voice_lines l ON l.id = r.line_id
    LEFT JOIN voice_calls c ON c.account_id = l.account_id AND c.id = r.call_id
  )
  SELECT p.happened_at, p.account_id, a.name, p.kind, p.provider_code, p.call_status, p.call_id, p.call_uuid, p.answered, p.row_expected
  FROM problems p LEFT JOIN accounts a ON a.id = p.account_id
  ORDER BY p.happened_at DESC, p.kind, p.call_id, p.call_uuid
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 100)
$$;
REVOKE ALL ON FUNCTION crm_platform_voice_problems(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_problems(integer) TO bodhinox_platform;

COMMIT;
