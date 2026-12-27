-- ca3-c: a call the AI made that failed before anybody answered is not "not confirmed". Often the phone was never dialled, so the phone company has no
-- record of it, and it claims no talk. One that was answered still counts. The three functions are those of 20270411211000 with this one condition more
-- (as in src/lib/voice/confirmation.ts); CREATE OR REPLACE keeps their owner and their grants, which are only said again.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421101600_voice_unconfirmed_outbound.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION crm_ops_voice()
RETURNS TABLE (active_lines integer, read_to_age_s double precision, unconfirmed_1h integer, unseen_1h integer,
  india_block_1h integer, busy_1h integer, stuck integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH calls AS (
    SELECT c.channel, c.direction, c.status, c.started_at, c.answered_at, c.ended_at, c.end_reason, c.provider_confirmed_at
    FROM (SELECT DISTINCT l.account_id FROM voice_lines l) w
    CROSS JOIN LATERAL (SELECT * FROM voice_calls x WHERE x.account_id = w.account_id AND x.started_at > now() - interval '1 day') c
  ), checked AS (
    SELECT (SELECT p.read_to FROM voice_provider_checks p WHERE p.provider = 'plivo') AS read_to
  )
  SELECT
    (SELECT count(*)::integer FROM voice_lines l WHERE l.status = 'active' AND l.deleted_at IS NULL),
    (SELECT extract(epoch FROM now() - k.read_to)::double precision FROM checked k),
    (SELECT count(*)::integer FROM calls c, checked k
      WHERE c.channel = 'pstn' AND c.provider_confirmed_at IS NULL AND NOT (c.direction = 'outbound' AND c.status = 'failed' AND c.answered_at IS NULL)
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

CREATE OR REPLACE FUNCTION crm_platform_voice_summary() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH checked AS (
    SELECT p.read_to, p.last_ok_at, p.last_error, p.last_error_at FROM voice_provider_checks p WHERE p.provider = 'plivo'
  ), calls AS (
    SELECT c.account_id, c.id, c.channel, c.status, c.started_at, c.answered_at, c.end_reason,
      CASE WHEN c.channel <> 'pstn' THEN 'not_needed'
        WHEN c.provider_confirmed_at IS NOT NULL THEN 'confirmed'
        WHEN c.direction = 'outbound' AND c.status = 'failed' AND c.answered_at IS NULL THEN 'waiting'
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

CREATE OR REPLACE FUNCTION crm_platform_voice_problems(p_limit integer)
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
      SELECT 'not_confirmed' AS kind FROM checked t WHERE c.channel = 'pstn' AND c.provider_confirmed_at IS NULL AND NOT (c.direction = 'outbound' AND c.status = 'failed' AND c.answered_at IS NULL)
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
