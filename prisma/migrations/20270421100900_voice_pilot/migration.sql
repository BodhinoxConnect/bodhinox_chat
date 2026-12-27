-- ca3-f: what a person found when they checked an AI call, and the pilot's figures for the platform console (AI calling, off by default).
--
-- voice_call_checks: one row per checked call, codes and counts only: no words, no number, no contact. It goes with its call, so an erasure takes
--   it along; it stays when only the words of the call are cleared. Every member reads, an agent and higher writes, each in their own name; a
--   correction names the last person. Nobody deletes a row. checked_by has no foreign key, as created_by of the sister tables: the id stays when
--   that person's account goes. The worker has no rights here.
-- crm_platform_voice_pilot(days): the last 7, 14 or 28 times 24 hours, per workspace and language. Counts, seconds and milliseconds only.
--   Refuses another number of days with invalid_days (ERRCODE 22023).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421100900_voice_pilot.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- The foreign keys lock accounts, then voice_calls, as a purge does.
CREATE TABLE voice_call_checks (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  call_id uuid NOT NULL,
  -- The agent named the business and said that it is an AI assistant.
  opening_ok boolean NOT NULL,
  task text NOT NULL CHECK (task IN ('done', 'not_done', 'none')),
  -- Details the agent had to ask for, and got.
  asked integer NOT NULL CHECK (asked BETWEEN 0 AND 20),
  captured integer NOT NULL CHECK (captured BETWEEN 0 AND 20),
  -- Details stored without a person, and right.
  written integer NOT NULL CHECK (written BETWEEN 0 AND 20),
  written_right integer NOT NULL CHECK (written_right BETWEEN 0 AND 20),
  opt_out text NOT NULL CHECK (opt_out IN ('none', 'honoured', 'missed')),
  checked_by uuid NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, call_id),
  CONSTRAINT voice_call_checks_call_fkey FOREIGN KEY (account_id, call_id)
    REFERENCES voice_calls (account_id, id) ON DELETE CASCADE,
  CONSTRAINT voice_call_checks_captured_of_asked CHECK (captured <= asked),
  CONSTRAINT voice_call_checks_right_of_written CHECK (written_right <= written)
);
ALTER TABLE voice_call_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_call_checks FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_call_checks FROM PUBLIC;
CREATE POLICY tenant_read ON voice_call_checks FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY agent_insert ON voice_call_checks FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('agent') AND checked_by = app_user_id());
CREATE POLICY agent_update ON voice_call_checks FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('agent'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('agent') AND checked_by = app_user_id());
GRANT SELECT, INSERT (call_id, opening_ok, task, asked, captured, written, written_right, opt_out, checked_by),
  UPDATE (opening_ok, task, asked, captured, written, written_right, opt_out, checked_by) ON voice_call_checks TO bodhinox_app;

-- For every role, the owner too: a check never moves to another call, and the time of a correction is the database's.
CREATE FUNCTION voice_call_checks_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF (NEW.account_id, NEW.call_id) IS DISTINCT FROM (OLD.account_id, OLD.call_id) THEN
    RAISE EXCEPTION 'voice_call_check_fixed' USING ERRCODE = '22023';
  END IF;
  NEW.checked_at := now();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION voice_call_checks_guard() FROM PUBLIC;
CREATE TRIGGER voice_call_checks_guard BEFORE UPDATE ON voice_call_checks
  FOR EACH ROW EXECUTE FUNCTION voice_call_checks_guard();

-- For the function below, as in 20270421100500; it only reads.
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY voice_rules_owner_read ON voice_call_checks FOR SELECT TO %I USING (true)', current_user);
  END IF;
END $$;

-- One row per workspace that has any of these figures. The counted calls are answered phone calls that the phone company confirmed and that began in
-- the period; no browser tests.
--   languages: one object per language of the counted calls (null when a call has none), all of it about those calls:
--     calls; delay_calls with a reply time, and delay_p50_ms, delay_p95_ms, the middle over the calls of each call's own p50 and p95 (null without one; p95 only of calls with a p50);
--     timed_calls with our length, provider_calls with one in the phone company's own reports (as in crm_platform_voice_usage, kept 30 days), both_calls
--     with both; our_seconds and provider_seconds, each over both_calls only, so a length missing on one side is no difference;
--     checks and the sums of voice_call_checks, by the day of the call and not of the check; opt_outs_voice, opt_outs_key: do-not-call entries.
--   opt_outs_voice_other, opt_outs_key_other: entries of the period without a counted call (deleted, erased, not confirmed, or begun before the period). In no language, so
--     all entries are these plus those in languages.
--   complaints_operator, complaints_authority: received in the period, open or closed. A complaint has no language.
CREATE FUNCTION crm_platform_voice_pilot(p_days integer)
RETURNS TABLE (account_id uuid, account_name text, complaints_operator bigint, complaints_authority bigint,
  opt_outs_voice_other bigint, opt_outs_key_other bigint, languages jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE since timestamptz;
BEGIN
  IF p_days IS NULL OR p_days NOT IN (7, 14, 28) THEN RAISE EXCEPTION 'invalid_days' USING ERRCODE = '22023'; END IF;
  since := now() - make_interval(hours => p_days * 24);
  RETURN QUERY
  WITH counted AS (
    SELECT c.account_id, c.id, c.language, c.duration_seconds FROM accounts w
    CROSS JOIN LATERAL (SELECT * FROM voice_calls x WHERE x.account_id = w.id AND x.started_at >= since) c
    WHERE c.channel = 'pstn' AND c.answered_at IS NOT NULL AND c.provider_confirmed_at IS NOT NULL
  ), reported AS (
    -- The webhook and the record of one call are one report. The note of a removed call (removed-calls.ts) is not the phone company's word.
    SELECT r.call_id, max(r.duration_seconds) AS seconds FROM voice_webhook_receipts r WHERE r.call_uuid <> r.call_id::text GROUP BY r.call_id
  ), wishes AS (
    -- One row per call, so no call is counted twice below; call_id is null for the entries without a counted call.
    SELECT e.account_id, c.id AS call_id, count(*) FILTER (WHERE e.source = 'voice') AS by_voice, count(*) FILTER (WHERE e.source = 'key') AS by_key
    FROM voice_dnc_entries e LEFT JOIN counted c ON c.account_id = e.account_id AND c.id = e.call_id
    WHERE e.source IN ('voice', 'key') AND e.created_at >= since GROUP BY e.account_id, c.id
  ), complained AS (
    SELECT t.account_id, count(*) FILTER (WHERE t.source = 'operator') AS operator, count(*) FILTER (WHERE t.source = 'authority') AS authority
    FROM voice_complaints t WHERE t.source IN ('operator', 'authority') AND t.created_at >= since GROUP BY t.account_id
  ), spoken AS (
    SELECT c.account_id, c.language, jsonb_build_object('language', c.language, 'calls', count(*),
      'delay_calls', count(m.reply_p50_ms),
      'delay_p50_ms', round(percentile_cont(0.5) WITHIN GROUP (ORDER BY m.reply_p50_ms)),
      'delay_p95_ms', round(percentile_cont(0.5) WITHIN GROUP (ORDER BY m.reply_p95_ms) FILTER (WHERE m.reply_p50_ms IS NOT NULL)),
      'timed_calls', count(c.duration_seconds), 'provider_calls', count(r.seconds),
      'both_calls', count(*) FILTER (WHERE c.duration_seconds IS NOT NULL AND r.seconds IS NOT NULL),
      'our_seconds', COALESCE(sum(c.duration_seconds) FILTER (WHERE r.seconds IS NOT NULL), 0),
      'provider_seconds', COALESCE(sum(r.seconds) FILTER (WHERE c.duration_seconds IS NOT NULL), 0),
      'checks', count(k.call_id), 'opening_ok', count(*) FILTER (WHERE k.opening_ok),
      'task_done', count(*) FILTER (WHERE k.task = 'done'), 'task_not_done', count(*) FILTER (WHERE k.task = 'not_done'),
      'asked', COALESCE(sum(k.asked), 0), 'captured', COALESCE(sum(k.captured), 0),
      'written', COALESCE(sum(k.written), 0), 'written_right', COALESCE(sum(k.written_right), 0),
      'opt_out_honoured', count(*) FILTER (WHERE k.opt_out = 'honoured'), 'opt_out_missed', count(*) FILTER (WHERE k.opt_out = 'missed'),
      'opt_outs_voice', COALESCE(sum(h.by_voice), 0), 'opt_outs_key', COALESCE(sum(h.by_key), 0)) AS figures
    FROM counted c
    LEFT JOIN voice_call_metrics m ON m.account_id = c.account_id AND m.call_id = c.id
    LEFT JOIN voice_call_checks k ON k.account_id = c.account_id AND k.call_id = c.id
    LEFT JOIN reported r ON r.call_id = c.id
    LEFT JOIN wishes h ON h.account_id = c.account_id AND h.call_id = c.id
    GROUP BY c.account_id, c.language
  ), listed AS (
    SELECT s.account_id, jsonb_agg(s.figures ORDER BY s.language NULLS LAST) AS languages FROM spoken s GROUP BY s.account_id
  )
  SELECT a.id, a.name, COALESCE(t.operator, 0), COALESCE(t.authority, 0), COALESCE(o.by_voice, 0), COALESCE(o.by_key, 0), COALESCE(l.languages, '[]'::jsonb)
  FROM accounts a
  LEFT JOIN listed l ON l.account_id = a.id
  LEFT JOIN complained t ON t.account_id = a.id
  LEFT JOIN wishes o ON o.account_id = a.id AND o.call_id IS NULL
  WHERE l.account_id IS NOT NULL OR t.account_id IS NOT NULL OR o.account_id IS NOT NULL
  ORDER BY a.name, a.id;
END $$;
REVOKE ALL ON FUNCTION crm_platform_voice_pilot(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_pilot(integer) TO bodhinox_platform;
COMMIT;
