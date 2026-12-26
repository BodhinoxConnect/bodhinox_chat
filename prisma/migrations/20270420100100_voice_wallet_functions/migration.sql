-- ca3-a: functions for the prepaid calling balance, and the check of the staff items allowed in the migration before.
--
-- For the app: crm_voice_minute_price(time), the price that counted then; no row means no price was set.
-- For the worker: voice_wallet_free_credit and voice_wallet_refundable, for the note about money left in a deleted workspace;
--   crm_voice_call_charge(...), what a call costs or why nothing, the one rule for settling and for the usage report;
--   crm_voice_topup_for_order(order), the workspace of a payment order before a tenant is known; crm_accounts_with_open_voice_holds().
-- For the platform console: crm_platform_voice_price_set, crm_platform_voice_prices, crm_platform_voice_wallet,
--   crm_platform_voice_wallet_entry (credit, refund, correction) and crm_platform_voice_usage. Every change needs a reason and writes the
--   platform audit row. Ids, amounts, times and counts only.
-- Refusals are fixed codes with ERRCODE 22023: unknown_account, reason_required, invalid_voice_price, voice_price_in_past,
--   invalid_wallet_entry, wallet_request_reused, unknown_topup, wallet_refund_too_high, wallet_balance_too_low, wallet_refund_free_credit,
--   wallet_free_credit_too_low, wallet_history_differs.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270420100100_voice_wallet_functions.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION crm_voice_minute_price(p_at timestamptz) RETURNS bigint
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
  SELECT r.paise FROM voice_rate_cards r WHERE r.item = 'pstn_minute' AND r.valid_from <= p_at
  ORDER BY r.valid_from DESC, r.created_at DESC, r.id LIMIT 1
$$;
REVOKE ALL ON FUNCTION crm_voice_minute_price(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_voice_minute_price(timestamptz) TO bodhinox_app, bodhinox_worker;

-- One phone call. outcome 'charge' comes with seconds: the smallest of our length, the phone company's (when it sent one) and the call's
-- own limit. 'wait' means too early to say. Everything else is free, by reason: missed, failed, our_fault, no_length (our service lost
-- its last report, which may come until an hour after the end and an hour after the confirmation), not_confirmed, no_word.
-- p_checked_to is voiceCheckedTo(): how far the phone company's records are complete.
-- What it costs: seconds * paise per minute / 60, rounded down.
CREATE FUNCTION crm_voice_call_charge(p_status text, p_end_reason text, p_ended_at timestamptz, p_confirmed_at timestamptz,
  p_duration integer, p_provider_duration integer, p_max_seconds integer, p_checked_to timestamptz)
RETURNS TABLE (outcome text, seconds integer)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
  SELECT o.outcome, CASE WHEN o.outcome = 'charge' THEN LEAST(p_duration, p_provider_duration, p_max_seconds) END
  FROM (SELECT CASE
    WHEN p_status IN ('ringing', 'dialing', 'in_progress') THEN 'wait'
    WHEN p_status IN ('missed', 'failed') THEN p_status
    WHEN p_end_reason IN ('provider_error', 'service_error', 'session_refused', 'service_never_joined') THEN 'our_fault'
    WHEN p_status = 'completed' AND p_confirmed_at IS NOT NULL AND p_duration IS NOT NULL THEN 'charge'
    WHEN p_status = 'completed' AND p_ended_at < now() - interval '1 hour' AND p_confirmed_at < now() - interval '1 hour' THEN 'no_length'
    WHEN p_confirmed_at IS NULL AND p_checked_to >= p_ended_at AND p_ended_at < now() - interval '1 hour' THEN 'not_confirmed'
    WHEN p_ended_at < now() - interval '72 hours' AND (p_confirmed_at IS NULL OR p_confirmed_at < now() - interval '1 hour') THEN 'no_word'
    ELSE 'wait' END AS outcome) o
$$;
REVOKE ALL ON FUNCTION crm_voice_call_charge(text, text, timestamptz, timestamptz, integer, integer, integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_voice_call_charge(text, text, timestamptz, timestamptz, integer, integer, integer, timestamptz) TO bodhinox_worker;

CREATE FUNCTION crm_voice_topup_for_order(p_order_id text) RETURNS TABLE (account_id uuid, topup_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT t.account_id, t.id FROM voice_topups t WHERE t.provider_order_id = p_order_id
$$;
REVOKE ALL ON FUNCTION crm_voice_topup_for_order(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_voice_topup_for_order(text) TO bodhinox_worker;

CREATE FUNCTION crm_accounts_with_open_voice_holds() RETURNS TABLE (account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT DISTINCT h.account_id FROM voice_wallet_holds h WHERE h.state = 'open'
$$;
REVOKE ALL ON FUNCTION crm_accounts_with_open_voice_holds() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_accounts_with_open_voice_holds() TO bodhinox_worker;

-- A null start means now. A start in the past is refused: calls of that time already have their price.
CREATE FUNCTION crm_platform_voice_price_set(p_paise bigint, p_valid_from timestamptz, p_admin_email text, p_reason text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE email text := lower(trim(p_admin_email)); start_at timestamptz := COALESCE(p_valid_from, now()); price_id uuid;
BEGIN
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_reason IS NULL OR char_length(trim(p_reason)) < 10 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF p_paise IS NULL OR p_paise NOT BETWEEN 1 AND 100000 THEN RAISE EXCEPTION 'invalid_voice_price' USING ERRCODE = '22023'; END IF;
  IF start_at < now() THEN RAISE EXCEPTION 'voice_price_in_past' USING ERRCODE = '22023'; END IF;
  INSERT INTO voice_rate_cards(item, paise, valid_from, created_by_email) VALUES ('pstn_minute', p_paise, start_at, email) RETURNING id INTO price_id;
  PERFORM crm_platform_audit(email, 'voice_price.set', NULL, price_id::text, trim(p_reason), jsonb_build_object('paise', p_paise, 'valid_from', start_at));
  RETURN price_id;
END $$;
REVOKE ALL ON FUNCTION crm_platform_voice_price_set(bigint, timestamptz, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_price_set(bigint, timestamptz, text, text) TO bodhinox_platform;

-- Newest start first. current: the price a call beginning now would get; the ones above it have not started yet.
CREATE FUNCTION crm_platform_voice_prices()
RETURNS TABLE (id uuid, paise bigint, valid_from timestamptz, created_by_email text, created_at timestamptz, current boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT r.id, r.paise, r.valid_from, r.created_by_email, r.created_at,
    r.valid_from <= now() AND row_number() OVER (PARTITION BY r.valid_from <= now() ORDER BY r.valid_from DESC, r.created_at DESC, r.id) = 1
  FROM voice_rate_cards r WHERE r.item = 'pstn_minute'
  ORDER BY r.valid_from DESC, r.created_at DESC, r.id LIMIT 100
$$;
REVOKE ALL ON FUNCTION crm_platform_voice_prices() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_prices() TO bodhinox_platform;

-- The free credit left in a balance. Paid money is spent first, so free credit is what stays to the end; free credit that is really used up
-- lowers no later refund. Told entry by entry: a credit adds to it, a correction that takes back free credit lowers it, and after every entry
-- there is never more of it than the balance. That comes down to: all credits less those corrections, less the most that spending ever went
-- beyond the paid money. Any other correction counts like a call: it may take back a payment that was charged back, and money that is gone
-- must not be refunded a second time.
-- One pass over the workspace's ledger in the order of its index, so only staff's reads and changes and a purge ask it, never a call.
-- Both functions read with the caller's own rights: a worker sees only the workspace it works for.
CREATE FUNCTION voice_wallet_free_credit(p_account uuid) RETURNS bigint
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
  SELECT COALESCE(sum(r.credit) + LEAST(0, min(r.paid)), 0)::bigint FROM (
    SELECT CASE WHEN l.kind = 'credit' OR l.from_credit THEN l.amount_paise ELSE 0 END AS credit,
      sum(CASE WHEN l.kind = 'credit' OR l.from_credit THEN 0 ELSE l.amount_paise END) OVER (ORDER BY l.seq ROWS UNBOUNDED PRECEDING) AS paid
    FROM voice_wallet_ledger l WHERE l.account_id = p_account) r
$$;
REVOKE ALL ON FUNCTION voice_wallet_free_credit(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION voice_wallet_free_credit(uuid) TO bodhinox_worker;

-- What may be paid back to a workspace in cash now, over all its top-ups together: the balance without the money of open holds and without
-- free credit.
CREATE FUNCTION voice_wallet_refundable(p_account uuid) RETURNS bigint
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
  SELECT GREATEST(0, w.balance_paise - voice_wallet_free_credit(p_account)
    - (SELECT COALESCE(sum(h.amount_paise), 0) FROM voice_wallet_holds h WHERE h.account_id = p_account AND h.state = 'open'))::bigint
  FROM voice_wallets w WHERE w.account_id = p_account
$$;
REVOKE ALL ON FUNCTION voice_wallet_refundable(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION voice_wallet_refundable(uuid) TO bodhinox_worker;

-- Null for an unknown workspace. matches: the stored balance equals the sum of the ledger. left_paise of a top-up: its entry less its
-- refunds; refundable_paise: what a refund may take from it now, in whole rupees. The newest 50 paid top-ups and the newest 50 others, so
-- orders that nobody paid never hide a payment.
CREATE FUNCTION crm_platform_voice_wallet(p_account uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT jsonb_build_object(
    'balance_paise', COALESCE(w.balance_paise, 0), 'held_paise', h.held, 'open_holds', h.open_holds,
    'free_credit_paise', voice_wallet_free_credit(a.id),
    'daily_cap_paise', w.daily_cap_paise, 'monthly_cap_paise', w.monthly_cap_paise,
    'matches', COALESCE(w.balance_paise, 0) = (SELECT COALESCE(sum(l.amount_paise), 0) FROM voice_wallet_ledger l WHERE l.account_id = a.id),
    'entries', (SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY e.seq DESC), '[]'::jsonb) FROM (
      SELECT l.seq, l.kind, l.amount_paise, l.call_id, l.seconds, l.paise_per_minute, l.topup_id, l.from_credit, l.created_at
      FROM voice_wallet_ledger l WHERE l.account_id = a.id ORDER BY l.seq DESC LIMIT 50) e),
    'topups', (SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY t.created_at DESC, t.id), '[]'::jsonb) FROM (
      SELECT p.id, p.credit_paise, p.charge_paise, p.status, p.provider_order_id, p.provider_payment_id, p.paid_at, p.created_at, x.left_paise,
        CASE WHEN p.status = 'paid' THEN LEAST(x.left_paise, f.refundable) / 100 * 100 ELSE 0 END AS refundable_paise
      FROM (SELECT y.*, row_number() OVER (PARTITION BY y.status = 'paid' ORDER BY y.created_at DESC, y.id) AS nth
        FROM voice_topups y WHERE y.account_id = a.id) p
      CROSS JOIN LATERAL (SELECT COALESCE(sum(l.amount_paise), 0)::bigint AS left_paise FROM voice_wallet_ledger l
        WHERE l.account_id = p.account_id AND l.topup_id = p.id) x
      WHERE p.nth <= 50) t))
  FROM accounts a LEFT JOIN voice_wallets w ON w.account_id = a.id
  CROSS JOIN LATERAL (SELECT COALESCE(voice_wallet_refundable(a.id), 0) AS refundable) f
  CROSS JOIN LATERAL (SELECT COALESCE(sum(x.amount_paise), 0) AS held, count(*) AS open_holds FROM voice_wallet_holds x
    WHERE x.account_id = a.id AND x.state = 'open') h
  WHERE a.id = p_account
$$;
REVOKE ALL ON FUNCTION crm_platform_voice_wallet(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_wallet(uuid) TO bodhinox_platform;

-- Staff add or take money. p_paise is always positive; a refund or correction lowers the balance, never below what open holds need.
-- A refund names a paid top-up of this workspace, is in whole rupees and takes at most what earlier refunds left of it, and never free
-- credit (voice_wallet_refundable). A correction takes paid money first, like a call, for example after a chargeback; with p_from_credit it
-- takes back free credit given by mistake, at most what is left of it. Staff never add paid money: what they add is a credit. The same request id again changes nothing and returns the first entry with changed = false; with other
-- values it is refused. While the balance differs from its history nothing is changed.
-- Lock order: accounts, the top-up, the wallet, as when a payment is credited. The refund's ledger row locks its top-up through the key, so
-- without the lock taken here first the two could wait for each other.
CREATE FUNCTION crm_platform_voice_wallet_entry(p_account uuid, p_kind text, p_paise bigint, p_topup uuid, p_request_id uuid,
  p_admin_email text, p_reason text, p_from_credit boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE email text := lower(trim(p_admin_email)); signed bigint := CASE WHEN p_kind = 'credit' THEN p_paise ELSE -p_paise END;
  request_key text := 'staff:' || p_request_id::text; entry voice_wallet_ledger%ROWTYPE; repeated boolean; held bigint; balance bigint;
BEGIN
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_reason IS NULL OR char_length(trim(p_reason)) < 10 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF p_request_id IS NULL OR p_kind IS NULL OR p_kind NOT IN ('credit', 'refund', 'correction') OR p_paise IS NULL
     OR p_paise NOT BETWEEN 1 AND 1000000000000 OR (p_kind = 'refund') <> (p_topup IS NOT NULL) OR (p_kind = 'refund' AND p_paise % 100 <> 0)
     OR p_from_credit IS NULL OR (p_from_credit AND p_kind <> 'correction') THEN
    RAISE EXCEPTION 'invalid_wallet_entry' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM accounts a WHERE a.id = p_account FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_account' USING ERRCODE = '22023'; END IF;
  IF p_kind = 'refund' THEN
    PERFORM 1 FROM voice_topups t WHERE t.account_id = p_account AND t.id = p_topup AND t.status = 'paid' FOR KEY SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'unknown_topup' USING ERRCODE = '22023'; END IF;
  END IF;
  INSERT INTO voice_wallets(account_id) VALUES (p_account) ON CONFLICT DO NOTHING;
  SELECT w.balance_paise INTO balance FROM voice_wallets w WHERE w.account_id = p_account FOR UPDATE;
  SELECT COALESCE(sum(h.amount_paise), 0) INTO held FROM voice_wallet_holds h WHERE h.account_id = p_account AND h.state = 'open';

  SELECT * INTO entry FROM voice_wallet_ledger l WHERE l.account_id = p_account AND l.entry_key = request_key;
  repeated := FOUND;
  IF repeated THEN
    IF entry.kind <> p_kind OR entry.amount_paise <> signed OR entry.topup_id IS DISTINCT FROM p_topup OR entry.from_credit <> p_from_credit THEN
      RAISE EXCEPTION 'wallet_request_reused' USING ERRCODE = '22023';
    END IF;
  ELSE
    IF balance <> (SELECT COALESCE(sum(l.amount_paise), 0) FROM voice_wallet_ledger l WHERE l.account_id = p_account) THEN
      RAISE EXCEPTION 'wallet_history_differs' USING ERRCODE = '22023';
    END IF;
    -- What is left of a top-up: its own entry less its earlier refunds.
    IF p_kind = 'refund' AND p_paise > (SELECT COALESCE(sum(l.amount_paise), 0) FROM voice_wallet_ledger l
        WHERE l.account_id = p_account AND l.topup_id = p_topup) THEN
      RAISE EXCEPTION 'wallet_refund_too_high' USING ERRCODE = '22023';
    END IF;
    IF signed < 0 AND balance - held + signed < 0 THEN RAISE EXCEPTION 'wallet_balance_too_low' USING ERRCODE = '22023'; END IF;
    IF p_kind = 'refund' AND p_paise > voice_wallet_refundable(p_account) THEN RAISE EXCEPTION 'wallet_refund_free_credit' USING ERRCODE = '22023'; END IF;
    IF p_from_credit AND p_paise > voice_wallet_free_credit(p_account) THEN RAISE EXCEPTION 'wallet_free_credit_too_low' USING ERRCODE = '22023'; END IF;
    INSERT INTO voice_wallet_ledger(account_id, kind, amount_paise, entry_key, topup_id, from_credit)
      VALUES (p_account, p_kind, signed, request_key, p_topup, p_from_credit) RETURNING * INTO entry;
    balance := balance + signed;
    PERFORM crm_platform_audit(email, 'voice_wallet.' || p_kind, p_account, entry.seq::text, trim(p_reason),
      jsonb_build_object('paise', signed, 'topup_id', p_topup, 'request_id', p_request_id)
        || CASE WHEN p_kind = 'correction' THEN jsonb_build_object('from_free_credit', p_from_credit) ELSE '{}'::jsonb END);
  END IF;
  RETURN jsonb_build_object('changed', NOT repeated, 'seq', entry.seq, 'kind', entry.kind, 'amount_paise', entry.amount_paise,
    'balance_paise', balance, 'held_paise', held, 'left_paise', (SELECT sum(l.amount_paise) FROM voice_wallet_ledger l
      WHERE l.account_id = p_account AND l.topup_id = p_topup));
END $$;
REVOKE ALL ON FUNCTION crm_platform_voice_wallet_entry(uuid, text, bigint, uuid, uuid, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_wallet_entry(uuid, text, bigint, uuid, uuid, text, text, boolean) TO bodhinox_platform;

-- One row per day of India time, both ends included, at most 93 days. Three views of the same day, to hold against the bills:
--   the phone company: provider_calls, provider_seconds and provider_minutes (each call rounded up), from its own reports, a call counted
--     once however often it was reported (kept 30 days);
--   speech and AI: heard_seconds, characters and tokens of all calls, browser tests too; taken_over calls (a second token; kept 30 days)
--     count too low, because the new agent starts from zero;
--   our charge: calls are phone calls only. chargeable_* and cost_paise follow crm_voice_call_charge at the price of the call's hold, else
--     the price when it began; unpriced_calls had none. not_charged counts the other calls by reason, 'wait' included. charged_* is what
--     was really taken, also for calls that are deleted since.
CREATE FUNCTION crm_platform_voice_usage(p_from date, p_to date)
RETURNS TABLE (day date, calls bigint, other_calls bigint, our_seconds bigint, provider_calls bigint, provider_seconds bigint, provider_minutes bigint,
  chargeable_calls bigint, chargeable_seconds bigint, cost_paise bigint, unpriced_calls bigint, not_charged jsonb, charged_calls bigint,
  charged_seconds bigint, charged_paise bigint, heard_seconds bigint, characters bigint, input_tokens bigint, output_tokens bigint, taken_over bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH days AS (
    SELECT p_from + n AS day FROM generate_series(0, LEAST(p_to - p_from, 92)) n
  ), span AS (
    SELECT min(d.day)::timestamp AT TIME ZONE 'Asia/Kolkata' AS from_at, (max(d.day) + 1)::timestamp AT TIME ZONE 'Asia/Kolkata' AS to_at FROM days d
  ), judged AS (
    SELECT (c.started_at AT TIME ZONE 'Asia/Kolkata')::date AS day, c.account_id, c.id, c.channel = 'pstn' AS phone, c.duration_seconds,
      CASE WHEN c.channel = 'pstn' THEN r.outcome END AS outcome, CASE WHEN c.channel = 'pstn' THEN r.seconds END AS seconds,
      COALESCE((SELECT h.paise_per_minute FROM voice_wallet_holds h WHERE h.account_id = c.account_id AND h.call_id = c.id),
        crm_voice_minute_price(c.started_at)) AS price
    FROM accounts w CROSS JOIN span s
    CROSS JOIN LATERAL (SELECT * FROM voice_calls x WHERE x.account_id = w.id AND x.started_at >= s.from_at AND x.started_at < s.to_at) c
    CROSS JOIN LATERAL crm_voice_call_charge(c.status, c.end_reason, c.ended_at, c.provider_confirmed_at, c.duration_seconds,
      c.provider_duration_seconds, c.max_call_seconds,
      (SELECT p.read_to - interval '5 minutes' FROM voice_provider_checks p WHERE p.provider = 'plivo')) r
  ), ours AS (
    SELECT j.day, count(*) FILTER (WHERE j.phone) AS calls, count(*) FILTER (WHERE NOT j.phone) AS other_calls,
      sum(j.duration_seconds) FILTER (WHERE j.phone) AS our_seconds,
      count(*) FILTER (WHERE j.outcome = 'charge') AS chargeable_calls, sum(j.seconds) AS chargeable_seconds,
      sum(j.seconds * j.price / 60) AS cost_paise, count(*) FILTER (WHERE j.outcome = 'charge' AND j.price IS NULL) AS unpriced_calls,
      sum(m.stt_seconds) AS heard_seconds, sum(m.tts_characters) AS characters, sum(m.llm_input_tokens) AS input_tokens, sum(m.llm_output_tokens) AS output_tokens,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM voice_call_tokens t WHERE t.call_id = j.id AND t.issue_no > 1)) AS taken_over
    FROM judged j LEFT JOIN voice_call_metrics m ON m.account_id = j.account_id AND m.call_id = j.id GROUP BY j.day
  ), free AS (
    SELECT f.day, jsonb_object_agg(f.outcome, f.n) AS not_charged
    FROM (SELECT j.day, j.outcome, count(*) AS n FROM judged j WHERE j.outcome <> 'charge' GROUP BY j.day, j.outcome) f GROUP BY f.day
  ), reported AS (
    SELECT (r.initiated_at AT TIME ZONE 'Asia/Kolkata')::date AS day, count(*) AS calls, sum(r.duration_seconds) AS seconds,
      sum((r.duration_seconds + 59) / 60) AS minutes
    FROM (SELECT DISTINCT ON (x.call_uuid) x.initiated_at, x.duration_seconds FROM voice_webhook_receipts x
      -- A note our own app leaves for a removed call (removed-calls.ts) carries that call's id here: not the phone company's word.
      WHERE x.call_uuid IS DISTINCT FROM x.call_id::text ORDER BY x.call_uuid, x.duration_seconds DESC NULLS LAST) r
    GROUP BY 1
  ), taken AS (
    SELECT (h.created_at AT TIME ZONE 'Asia/Kolkata')::date AS day, count(*) AS calls, sum(h.seconds) AS seconds, sum(h.charged_paise) AS paise
    FROM voice_wallet_holds h CROSS JOIN span s WHERE h.state = 'charged' AND h.created_at >= s.from_at AND h.created_at < s.to_at GROUP BY 1
  )
  SELECT d.day, COALESCE(o.calls, 0), COALESCE(o.other_calls, 0), COALESCE(o.our_seconds, 0)::bigint,
    COALESCE(p.calls, 0), COALESCE(p.seconds, 0)::bigint, COALESCE(p.minutes, 0)::bigint,
    COALESCE(o.chargeable_calls, 0), COALESCE(o.chargeable_seconds, 0)::bigint, COALESCE(o.cost_paise, 0)::bigint, COALESCE(o.unpriced_calls, 0),
    COALESCE(f.not_charged, '{}'::jsonb), COALESCE(k.calls, 0), COALESCE(k.seconds, 0)::bigint, COALESCE(k.paise, 0)::bigint,
    COALESCE(o.heard_seconds, 0)::bigint, COALESCE(o.characters, 0)::bigint, COALESCE(o.input_tokens, 0)::bigint, COALESCE(o.output_tokens, 0)::bigint,
    COALESCE(o.taken_over, 0)
  FROM days d LEFT JOIN ours o ON o.day = d.day LEFT JOIN free f ON f.day = d.day LEFT JOIN reported p ON p.day = d.day LEFT JOIN taken k ON k.day = d.day
  ORDER BY d.day
$$;
REVOKE ALL ON FUNCTION crm_platform_voice_usage(date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_usage(date, date) TO bodhinox_platform;

-- Reads and writes go on while the rows are checked.
ALTER TABLE billing_reconciliation_items VALIDATE CONSTRAINT billing_reconciliation_items_kind_check;
COMMIT;
