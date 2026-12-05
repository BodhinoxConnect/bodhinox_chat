-- Platform AI usage and cost (managed AI, PR 6; docs/platform-console.md "AI usage and cost").
--
-- Console reads and writes for what AI costs the platform. Money is platform-only: every function here is
-- SECURITY DEFINER, revoked from PUBLIC and executable by bodhinox_platform alone (the console checks the
-- console role: super_admin and billing read, super_admin writes). bodhinox_app and bodhinox_worker get
-- nothing new. Ids, names and numbers only: no message content, prompts or keys.
--
--   crm_platform_ai_usage(from, to, group)   totals for IST days from..to (at most 367 days) grouped by
--                                            'total' | 'kind' (chat, embedding) | 'key_source' (platform,
--                                            workspace, unknown for rows before PR 2) | 'workspace' (name,
--                                            plan, credits used) | 'model' | 'day'. Calls, tokens, cost
--                                            (sum of the stored cost_micro_usd; never recomputed), calls with
--                                            no price, and AI credits used (settled usage_events, quarter
--                                            credits, for total, kind 'chat', workspace and day).
--   crm_platform_ai_prices()                 the price in effect now per provider, model and kind.
--   crm_platform_ai_prices_missing(days)     models used in the last `days` days with no price then or now.
--   crm_platform_ai_price_set(...)           a new price from now on (source 'manual'), with a reason and a
--                                            platform audit row in the same transaction. Old usage rows keep
--                                            the cost they were stored with.
--   crm_platform_ai_cost_alert(days)         the daily cost threshold and the workspaces whose cost on an IST
--                                            day in the last `days` days went above it.
--   crm_platform_ai_cost_alert_set(...)      sets or clears the threshold, with a reason and an audit row.
--
-- platform_ai_cost_alert: one row (the threshold) or none (off). No tenant column: FORCE RLS with an owner
-- policy only, no table grants. ai_usage_log gains an owner read policy (only if the owner has none and does not bypass RLS) so the
-- definers above can sum across workspaces; usage_events already has one (20261112100200).
SET LOCAL lock_timeout = '5s';

CREATE TABLE platform_ai_cost_alert (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  -- A workspace whose AI cost on one IST day is above this is listed (micro-USD; 1 = $0.000001).
  daily_micro_usd bigint NOT NULL CHECK (daily_micro_usd BETWEEN 1 AND 1000000000000),
  updated_by text NOT NULL CHECK (char_length(updated_by) BETWEEN 3 AND 254 AND updated_by LIKE '%@%'),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE platform_ai_cost_alert ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_ai_cost_alert FORCE ROW LEVEL SECURITY;
REVOKE ALL ON platform_ai_cost_alert FROM PUBLIC;
DO $$ BEGIN
  EXECUTE format('CREATE POLICY platform_ai_cost_alert_owner ON platform_ai_cost_alert FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user)
     AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'ai_usage_log'
      AND current_user::name = ANY(p.roles) AND p.cmd IN ('SELECT','ALL')) THEN
    EXECUTE format('CREATE POLICY platform_owner_read ON ai_usage_log FOR SELECT TO %I USING (true)', current_user); -- additive-exception: owner-only read policy for the console definers, skipped for a superuser owner
  END IF;
END $$;

-- The plan a workspace is on, as the console's Subscribers list shows it.
CREATE FUNCTION crm_platform_ai_plan_of(p_account uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT CASE WHEN s.account_id IS NULL THEN 'enterprise' WHEN s.status IN ('suspended','cancelled','incomplete') THEN 'free' ELSE s.plan_id END
  FROM (SELECT p_account AS id) a LEFT JOIN account_subscriptions s ON s.account_id = a.id
$$;
REVOKE ALL ON FUNCTION crm_platform_ai_plan_of(uuid) FROM PUBLIC;

-- ------------------------------------------------------------------ usage and cost
CREATE FUNCTION crm_platform_ai_usage(p_from date, p_to date, p_group text)
RETURNS TABLE(group_key text, account_id uuid, workspace_name text, plan_id text, provider text, model text, day date,
  calls bigint, prompt_tokens bigint, completion_tokens bigint, total_tokens bigint, cost_micro_usd bigint, unpriced_calls bigint,
  credit_quarters bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE t0 timestamptz; t1 timestamptz;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 366 THEN
    RAISE EXCEPTION 'invalid_usage_range' USING ERRCODE = '22023';
  END IF;
  IF p_group IS NULL OR p_group NOT IN ('total','kind','key_source','workspace','model','day') THEN
    RAISE EXCEPTION 'invalid_usage_group' USING ERRCODE = '22023';
  END IF;
  t0 := p_from::timestamp AT TIME ZONE 'Asia/Kolkata';
  t1 := (p_to + 1)::timestamp AT TIME ZONE 'Asia/Kolkata';

  IF p_group = 'total' THEN
    RETURN QUERY
      SELECT 'total'::text, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::date,
        count(*)::bigint, COALESCE(sum(l.prompt_tokens), 0)::bigint, COALESCE(sum(l.completion_tokens), 0)::bigint,
        COALESCE(sum(l.total_tokens), 0)::bigint, COALESCE(sum(l.cost_micro_usd), 0)::bigint,
        (count(*) FILTER (WHERE l.cost_micro_usd IS NULL))::bigint,
        (SELECT COALESCE(sum(e.quantity), 0)::bigint FROM usage_events e
          WHERE e.metric = 'ai_credit_quarters' AND e.state = 'settled' AND e.reserved_at >= t0 AND e.reserved_at < t1)
      FROM ai_usage_log l WHERE l.created_at >= t0 AND l.created_at < t1;

  ELSIF p_group IN ('kind', 'key_source') THEN
    RETURN QUERY
      WITH k(key) AS (SELECT unnest(CASE WHEN p_group = 'kind' THEN ARRAY['chat','embedding'] ELSE ARRAY['platform','workspace','unknown'] END)),
      u AS (
        SELECT CASE WHEN p_group = 'kind' THEN (CASE WHEN l.mode = 'embedding' THEN 'embedding' ELSE 'chat' END)
                    ELSE COALESCE(l.key_source, 'unknown') END AS key,
          count(*) AS calls, sum(l.prompt_tokens) AS pt, sum(l.completion_tokens) AS ct, sum(l.total_tokens) AS tt,
          sum(l.cost_micro_usd) AS cost, count(*) FILTER (WHERE l.cost_micro_usd IS NULL) AS unpriced
        FROM ai_usage_log l WHERE l.created_at >= t0 AND l.created_at < t1 GROUP BY 1)
      SELECT k.key, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::date,
        COALESCE(u.calls, 0)::bigint, COALESCE(u.pt, 0)::bigint, COALESCE(u.ct, 0)::bigint, COALESCE(u.tt, 0)::bigint,
        COALESCE(u.cost, 0)::bigint, COALESCE(u.unpriced, 0)::bigint,
        -- Credits are charged for chat only; they cannot be split by whose key paid.
        CASE WHEN p_group = 'kind' AND k.key = 'chat' THEN (SELECT COALESCE(sum(e.quantity), 0)::bigint FROM usage_events e
          WHERE e.metric = 'ai_credit_quarters' AND e.state = 'settled' AND e.reserved_at >= t0 AND e.reserved_at < t1)
          WHEN p_group = 'kind' THEN 0::bigint END
      FROM k LEFT JOIN u ON u.key = k.key;

  ELSIF p_group = 'workspace' THEN
    RETURN QUERY
      WITH u AS (
        SELECT l.account_id AS acc, count(*) AS calls, sum(l.prompt_tokens) AS pt, sum(l.completion_tokens) AS ct,
          sum(l.total_tokens) AS tt, sum(l.cost_micro_usd) AS cost, count(*) FILTER (WHERE l.cost_micro_usd IS NULL) AS unpriced
        FROM ai_usage_log l WHERE l.created_at >= t0 AND l.created_at < t1 GROUP BY 1),
      c AS (
        SELECT e.account_id AS acc, sum(e.quantity) AS q FROM usage_events e
        WHERE e.metric = 'ai_credit_quarters' AND e.state = 'settled' AND e.reserved_at >= t0 AND e.reserved_at < t1 GROUP BY 1),
      w AS (SELECT COALESCE(u.acc, c.acc) AS acc, u.calls, u.pt, u.ct, u.tt, u.cost, u.unpriced, c.q FROM u FULL JOIN c ON c.acc = u.acc)
      SELECT 'workspace'::text, w.acc, a.name, crm_platform_ai_plan_of(w.acc), NULL::text, NULL::text, NULL::date,
        COALESCE(w.calls, 0)::bigint, COALESCE(w.pt, 0)::bigint, COALESCE(w.ct, 0)::bigint, COALESCE(w.tt, 0)::bigint,
        COALESCE(w.cost, 0)::bigint, COALESCE(w.unpriced, 0)::bigint, COALESCE(w.q, 0)::bigint
      FROM w JOIN accounts a ON a.id = w.acc
      ORDER BY COALESCE(w.cost, 0) DESC, COALESCE(w.tt, 0) DESC, w.acc
      LIMIT 5000;

  ELSIF p_group = 'model' THEN
    RETURN QUERY
      SELECT (CASE WHEN l.mode = 'embedding' THEN 'embedding' ELSE 'chat' END)::text, NULL::uuid, NULL::text, NULL::text,
        (CASE WHEN l.provider = 'openai_compatible' AND l.model LIKE '%/%' THEN 'openrouter' ELSE l.provider END)::text,
        lower(btrim(l.model))::text, NULL::date,
        count(*)::bigint, sum(l.prompt_tokens)::bigint, sum(l.completion_tokens)::bigint, sum(l.total_tokens)::bigint,
        COALESCE(sum(l.cost_micro_usd), 0)::bigint, (count(*) FILTER (WHERE l.cost_micro_usd IS NULL))::bigint, NULL::bigint
      FROM ai_usage_log l WHERE l.created_at >= t0 AND l.created_at < t1
      GROUP BY 1, 5, 6
      ORDER BY 12 DESC, 11 DESC, 5, 6
      LIMIT 1000;

  ELSE -- day: every IST day of the range, empty days included
    RETURN QUERY
      WITH d AS (SELECT generate_series(p_from, p_to, interval '1 day')::date AS day),
      u AS (
        SELECT (l.created_at AT TIME ZONE 'Asia/Kolkata')::date AS day, count(*) AS calls, sum(l.prompt_tokens) AS pt,
          sum(l.completion_tokens) AS ct, sum(l.total_tokens) AS tt, sum(l.cost_micro_usd) AS cost,
          count(*) FILTER (WHERE l.cost_micro_usd IS NULL) AS unpriced
        FROM ai_usage_log l WHERE l.created_at >= t0 AND l.created_at < t1 GROUP BY 1),
      c AS (
        SELECT (e.reserved_at AT TIME ZONE 'Asia/Kolkata')::date AS day, sum(e.quantity) AS q FROM usage_events e
        WHERE e.metric = 'ai_credit_quarters' AND e.state = 'settled' AND e.reserved_at >= t0 AND e.reserved_at < t1 GROUP BY 1)
      SELECT 'day'::text, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, d.day,
        COALESCE(u.calls, 0)::bigint, COALESCE(u.pt, 0)::bigint, COALESCE(u.ct, 0)::bigint, COALESCE(u.tt, 0)::bigint,
        COALESCE(u.cost, 0)::bigint, COALESCE(u.unpriced, 0)::bigint, COALESCE(c.q, 0)::bigint
      FROM d LEFT JOIN u ON u.day = d.day LEFT JOIN c ON c.day = d.day
      ORDER BY d.day;
  END IF;
END $$;
REVOKE ALL ON FUNCTION crm_platform_ai_usage(date, date, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_ai_usage(date, date, text) TO bodhinox_platform;

-- ------------------------------------------------------------------ prices
CREATE FUNCTION crm_platform_ai_prices()
RETURNS TABLE(id uuid, provider text, model text, kind text, input_micro_usd_per_mtok bigint, output_micro_usd_per_mtok bigint,
  effective_from timestamptz, source text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT p.id, p.provider, p.model, p.kind, p.input_micro_usd_per_mtok, p.output_micro_usd_per_mtok, p.effective_from, p.source
  FROM (SELECT DISTINCT ON (x.provider, x.model, x.kind) x.* FROM platform_ai_model_prices x
        WHERE x.effective_from <= now() ORDER BY x.provider, x.model, x.kind, x.effective_from DESC) p
  ORDER BY p.kind, p.provider, p.model
$$;
REVOKE ALL ON FUNCTION crm_platform_ai_prices() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_ai_prices() TO bodhinox_platform;

-- Models whose calls in the last p_days days (1..366, default 30) were stored without a cost and that still
-- have no price now, under the names prices are kept by (src/lib/ai/pricing.ts pricingProvider).
CREATE FUNCTION crm_platform_ai_prices_missing(p_days integer)
RETURNS TABLE(provider text, model text, kind text, calls bigint, total_tokens bigint, last_seen timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH m AS (
    SELECT CASE WHEN l.provider = 'openai_compatible' AND l.model LIKE '%/%' THEN 'openrouter' ELSE l.provider END AS provider,
      lower(btrim(l.model)) AS model, CASE WHEN l.mode = 'embedding' THEN 'embedding' ELSE 'chat' END AS kind,
      l.total_tokens, l.created_at
    FROM ai_usage_log l
    WHERE l.created_at >= now() - make_interval(days => LEAST(GREATEST(COALESCE(p_days, 30), 1), 366)) AND l.cost_micro_usd IS NULL)
  SELECT m.provider, m.model, m.kind, count(*)::bigint, COALESCE(sum(m.total_tokens), 0)::bigint, max(m.created_at)
  FROM m
  WHERE NOT EXISTS (SELECT 1 FROM platform_ai_model_prices p
    WHERE p.provider = m.provider AND p.model = m.model AND p.kind = m.kind AND p.effective_from <= now())
  GROUP BY m.provider, m.model, m.kind
  ORDER BY count(*) DESC, m.provider, m.model
  LIMIT 500
$$;
REVOKE ALL ON FUNCTION crm_platform_ai_prices_missing(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_ai_prices_missing(integer) TO bodhinox_platform;

-- A new price for one provider, model and kind, in effect from now on. Same as the price in effect: no
-- write, no audit row ('changed': false). Refusals: reason_required, invalid_ai_price.
CREATE FUNCTION crm_platform_ai_price_set(p_admin_email text, p_reason text, p_provider text, p_model text, p_kind text,
  p_input bigint, p_output bigint) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE reason text := trim(p_reason); email text := lower(trim(p_admin_email)); mdl text := lower(btrim(p_model));
  cur platform_ai_model_prices%ROWTYPE; rec platform_ai_model_prices%ROWTYPE; found_row boolean;
BEGIN
  IF reason IS NULL OR char_length(reason) < 10 OR char_length(reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_provider IS NULL OR mdl IS NULL OR p_kind IS NULL OR p_input IS NULL OR p_output IS NULL THEN
    RAISE EXCEPTION 'invalid_ai_price' USING ERRCODE = '22023';
  END IF;
  -- One change at a time per model, so two admins cannot both read the same "before".
  PERFORM pg_advisory_xact_lock(hashtext('platform_ai_price:' || p_provider || ':' || mdl || ':' || p_kind));
  SELECT * INTO cur FROM platform_ai_model_prices x WHERE x.provider = p_provider AND x.model = mdl AND x.kind = p_kind
    AND x.effective_from <= now() ORDER BY x.effective_from DESC LIMIT 1;
  found_row := FOUND;
  IF found_row AND cur.input_micro_usd_per_mtok = p_input AND cur.output_micro_usd_per_mtok = p_output THEN
    RETURN jsonb_build_object('changed', false);
  END IF;
  BEGIN
    INSERT INTO platform_ai_model_prices(provider, model, kind, input_micro_usd_per_mtok, output_micro_usd_per_mtok, effective_from, source)
      VALUES (p_provider, mdl, p_kind, p_input, p_output, now(), 'manual') RETURNING * INTO rec;
  EXCEPTION WHEN check_violation OR not_null_violation OR unique_violation THEN
    RAISE EXCEPTION 'invalid_ai_price' USING ERRCODE = '22023';
  END;
  PERFORM crm_platform_audit(email, 'ai_price.changed', NULL, left(rec.provider || ':' || rec.model || ':' || rec.kind, 200), reason,
    jsonb_build_object('provider', rec.provider, 'model', rec.model, 'kind', rec.kind,
      'input_micro_usd_per_mtok', rec.input_micro_usd_per_mtok, 'output_micro_usd_per_mtok', rec.output_micro_usd_per_mtok,
      'effective_from', rec.effective_from,
      'before', CASE WHEN found_row THEN jsonb_build_object('input_micro_usd_per_mtok', cur.input_micro_usd_per_mtok,
        'output_micro_usd_per_mtok', cur.output_micro_usd_per_mtok, 'source', cur.source, 'effective_from', cur.effective_from) END));
  RETURN jsonb_build_object('changed', true, 'id', rec.id, 'effective_from', rec.effective_from);
END $$;
REVOKE ALL ON FUNCTION crm_platform_ai_price_set(text, text, text, text, text, bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_ai_price_set(text, text, text, text, text, bigint, bigint) TO bodhinox_platform;

-- ------------------------------------------------------------------ daily cost alert
-- The threshold (null when off) and the workspaces above it on an IST day in the last p_days days
-- (1..31, default 7, today included), most recent day and highest cost first, at most 200.
CREATE FUNCTION crm_platform_ai_cost_alert(p_days integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE cfg platform_ai_cost_alert%ROWTYPE; days integer := LEAST(GREATEST(COALESCE(p_days, 7), 1), 31);
  today date := (now() AT TIME ZONE 'Asia/Kolkata')::date; t0 timestamptz; list jsonb;
BEGIN
  SELECT * INTO cfg FROM platform_ai_cost_alert WHERE id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('daily_micro_usd', NULL, 'updated_by', NULL, 'updated_at', NULL, 'days', days, 'workspaces', '[]'::jsonb);
  END IF;
  t0 := (today - (days - 1))::timestamp AT TIME ZONE 'Asia/Kolkata';
  SELECT COALESCE(jsonb_agg(jsonb_build_object('account_id', o.acc, 'workspace_name', a.name, 'plan_id', crm_platform_ai_plan_of(o.acc),
      'day', o.day, 'cost_micro_usd', o.cost, 'calls', o.calls) ORDER BY o.day DESC, o.cost DESC, o.acc), '[]'::jsonb)
    INTO list
  FROM (
    SELECT l.account_id AS acc, (l.created_at AT TIME ZONE 'Asia/Kolkata')::date AS day, sum(l.cost_micro_usd)::bigint AS cost, count(*) AS calls
    FROM ai_usage_log l WHERE l.created_at >= t0
    GROUP BY 1, 2 HAVING sum(l.cost_micro_usd) > cfg.daily_micro_usd
    ORDER BY 2 DESC, 3 DESC LIMIT 200) o
  JOIN accounts a ON a.id = o.acc;
  RETURN jsonb_build_object('daily_micro_usd', cfg.daily_micro_usd, 'updated_by', cfg.updated_by, 'updated_at', cfg.updated_at,
    'days', days, 'workspaces', list);
END $$;
REVOKE ALL ON FUNCTION crm_platform_ai_cost_alert(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_ai_cost_alert(integer) TO bodhinox_platform;

-- Sets the threshold (micro-USD) or, with NULL, turns the alert off. Unchanged: no write, no audit row.
-- Refusals: reason_required, invalid_ai_cost_alert.
CREATE FUNCTION crm_platform_ai_cost_alert_set(p_admin_email text, p_reason text, p_daily_micro_usd bigint) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE reason text := trim(p_reason); email text := lower(trim(p_admin_email)); before bigint;
BEGIN
  IF reason IS NULL OR char_length(reason) < 10 OR char_length(reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_daily_micro_usd IS NOT NULL AND p_daily_micro_usd NOT BETWEEN 1 AND 1000000000000 THEN
    RAISE EXCEPTION 'invalid_ai_cost_alert' USING ERRCODE = '22023';
  END IF;
  SELECT daily_micro_usd INTO before FROM platform_ai_cost_alert WHERE id FOR UPDATE;
  IF before IS NOT DISTINCT FROM p_daily_micro_usd THEN RETURN jsonb_build_object('changed', false); END IF;
  IF p_daily_micro_usd IS NULL THEN
    DELETE FROM platform_ai_cost_alert WHERE id;
  ELSE
    INSERT INTO platform_ai_cost_alert(id, daily_micro_usd, updated_by, updated_at) VALUES (true, p_daily_micro_usd, email, now())
      ON CONFLICT (id) DO UPDATE SET daily_micro_usd = EXCLUDED.daily_micro_usd, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
  END IF;
  PERFORM crm_platform_audit(email, 'ai_cost_alert.changed', NULL, 'ai_cost_alert', reason,
    jsonb_build_object('daily_micro_usd', p_daily_micro_usd, 'before', before));
  RETURN jsonb_build_object('changed', true);
END $$;
REVOKE ALL ON FUNCTION crm_platform_ai_cost_alert_set(text, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_ai_cost_alert_set(text, text, bigint) TO bodhinox_platform;
