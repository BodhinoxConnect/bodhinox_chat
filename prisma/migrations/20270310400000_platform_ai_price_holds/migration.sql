-- fix-l: daily OpenRouter price refresh with a hold for large moves (docs/deployment/railway.md, fix-l).
--
-- The worker's daily job (ai.price_refresh, src/lib/ai/price-refresh.ts) offers the catalogue price of every
-- OpenRouter chat model that already has a price. The rule is enforced HERE, so the worker role cannot apply a
-- large move: a price component that moves by more than half (or from 0 to anything) holds the whole change in
-- platform_ai_price_holds until a super admin approves or dismisses it in the console. The move is measured from the
-- price in effect AND from the last price a person set or approved, so small daily moves cannot add up unseen. Held prices live in their
-- own table because every reader of platform_ai_model_prices treats each row there as a live price.
-- Prices already stored on ai_usage_log rows are never touched.
--
--   platform_ai_price_refresh(model, input, output)   worker only; provider 'openrouter' and kind 'chat' are fixed.
--     'no_price' | 'unchanged' | 'held' | 'dismissed' (an admin already refused exactly this change) | 'recent' | 'applied'
--   crm_platform_ai_price_holds()                     console: the open holds, with the price in effect now
--   crm_platform_ai_price_hold_resolve(...)           console: approve (writes the price) or dismiss, audited; a proposal
--                                                     not seen in the catalogue for 48 hours can only be dismissed
--
-- Additive: no existing table or function changes.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE platform_ai_price_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL CHECK (provider ~ '^[a-z0-9_]{1,64}$'),
  model text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 200 AND model = lower(btrim(model))),
  kind text NOT NULL CHECK (kind IN ('chat','embedding')),
  current_input_micro_usd_per_mtok bigint NOT NULL CHECK (current_input_micro_usd_per_mtok BETWEEN 0 AND 1000000000000),
  current_output_micro_usd_per_mtok bigint NOT NULL CHECK (current_output_micro_usd_per_mtok BETWEEN 0 AND 1000000000000),
  proposed_input_micro_usd_per_mtok bigint NOT NULL CHECK (proposed_input_micro_usd_per_mtok BETWEEN 0 AND 1000000000000),
  proposed_output_micro_usd_per_mtok bigint NOT NULL CHECK (proposed_output_micro_usd_per_mtok BETWEEN 0 AND 1000000000000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','approved','dismissed','superseded')),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by text CHECK (resolved_by IS NULL OR char_length(resolved_by) BETWEEN 3 AND 254),
  CHECK ((status = 'open') = (resolved_at IS NULL))
);
-- One open hold per model.
CREATE UNIQUE INDEX platform_ai_price_holds_open_key ON platform_ai_price_holds(provider, model, kind) WHERE status = 'open';
CREATE INDEX platform_ai_price_holds_model_idx ON platform_ai_price_holds(provider, model, kind, last_seen_at DESC);

ALTER TABLE platform_ai_price_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_ai_price_holds FORCE ROW LEVEL SECURITY;
REVOKE ALL ON platform_ai_price_holds FROM PUBLIC;
-- Owner only (the definers below run as the owner); no grant to any runtime role.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY platform_ai_price_holds_owner ON platform_ai_price_holds FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- ------------------------------------------------------------------ the daily refresh (worker)
CREATE FUNCTION platform_ai_price_refresh(p_model text, p_input bigint, p_output bigint) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE mdl text := lower(btrim(p_model)); cur platform_ai_model_prices%ROWTYPE; rec platform_ai_model_prices%ROWTYPE;
  h platform_ai_price_holds%ROWTYPE; old_in bigint; old_out bigint; ref_in bigint; ref_out bigint;
BEGIN
  IF mdl IS NULL OR p_input IS NULL OR p_output IS NULL
    OR p_input NOT BETWEEN 0 AND 1000000000000 OR p_output NOT BETWEEN 0 AND 1000000000000 THEN
    RAISE EXCEPTION 'invalid_ai_price' USING ERRCODE = '22023';
  END IF;
  -- The key crm_platform_ai_price_set takes: a price set by hand and the refresh never interleave.
  PERFORM pg_advisory_xact_lock(hashtext('platform_ai_price:' || 'openrouter' || ':' || mdl || ':' || 'chat'));
  SELECT * INTO cur FROM platform_ai_model_prices x WHERE x.provider = 'openrouter' AND x.model = mdl AND x.kind = 'chat'
    AND x.effective_from <= now() ORDER BY x.effective_from DESC LIMIT 1;
  -- A first price is never automatic.
  IF NOT FOUND THEN RETURN 'no_price'; END IF;
  old_in := cur.input_micro_usd_per_mtok;
  old_out := cur.output_micro_usd_per_mtok;

  IF old_in = p_input AND old_out = p_output THEN
    UPDATE platform_ai_price_holds x SET status = 'superseded', resolved_at = now()
      WHERE x.provider = 'openrouter' AND x.model = mdl AND x.kind = 'chat' AND x.status = 'open';
    RETURN 'unchanged';
  END IF;

  -- The last price a person chose: set by hand, or approved here. Without one, only the price in effect counts.
  SELECT r.i, r.o INTO ref_in, ref_out FROM (
    SELECT x.input_micro_usd_per_mtok AS i, x.output_micro_usd_per_mtok AS o, x.effective_from AS at FROM platform_ai_model_prices x
      WHERE x.provider = 'openrouter' AND x.model = mdl AND x.kind = 'chat' AND x.source = 'manual' AND x.effective_from <= now()
    UNION ALL
    SELECT x.proposed_input_micro_usd_per_mtok, x.proposed_output_micro_usd_per_mtok, x.resolved_at FROM platform_ai_price_holds x
      WHERE x.provider = 'openrouter' AND x.model = mdl AND x.kind = 'chat' AND x.status = 'approved'
  ) r ORDER BY r.at DESC LIMIT 1;
  ref_in := COALESCE(ref_in, old_in);
  ref_out := COALESCE(ref_out, old_out);

  -- More than half of the old price, either way; from 0 every move is large (abs * 2 > 0).
  IF abs(p_input - old_in) * 2 > old_in OR abs(p_output - old_out) * 2 > old_out
    OR abs(p_input - ref_in) * 2 > ref_in OR abs(p_output - ref_out) * 2 > ref_out THEN
    SELECT * INTO h FROM platform_ai_price_holds x WHERE x.provider = 'openrouter' AND x.model = mdl AND x.kind = 'chat'
      ORDER BY (x.status = 'open') DESC, x.last_seen_at DESC LIMIT 1;
    IF FOUND AND h.status = 'open' THEN
      UPDATE platform_ai_price_holds x SET current_input_micro_usd_per_mtok = old_in, current_output_micro_usd_per_mtok = old_out,
        proposed_input_micro_usd_per_mtok = p_input, proposed_output_micro_usd_per_mtok = p_output, last_seen_at = now()
        WHERE x.id = h.id;
    ELSIF FOUND AND h.status = 'dismissed'
      AND h.proposed_input_micro_usd_per_mtok = p_input AND h.proposed_output_micro_usd_per_mtok = p_output
      AND h.current_input_micro_usd_per_mtok = old_in AND h.current_output_micro_usd_per_mtok = old_out THEN
      RETURN 'dismissed'; -- An admin already said no to exactly this change: do not ask again every day.
    ELSE
      INSERT INTO platform_ai_price_holds(provider, model, kind, current_input_micro_usd_per_mtok, current_output_micro_usd_per_mtok,
        proposed_input_micro_usd_per_mtok, proposed_output_micro_usd_per_mtok)
        VALUES ('openrouter', mdl, 'chat', old_in, old_out, p_input, p_output);
    END IF;
    RETURN 'held';
  END IF;

  -- One automatic change per model per 20 hours, so repeated calls cannot add up small moves.
  IF cur.source = 'openrouter' AND cur.effective_from > now() - interval '20 hours' THEN RETURN 'recent'; END IF;

  BEGIN
    INSERT INTO platform_ai_model_prices(provider, model, kind, input_micro_usd_per_mtok, output_micro_usd_per_mtok, effective_from, source)
      VALUES ('openrouter', mdl, 'chat', p_input, p_output, now(), 'openrouter') RETURNING * INTO rec;
  EXCEPTION WHEN check_violation OR not_null_violation OR unique_violation THEN
    RAISE EXCEPTION 'invalid_ai_price' USING ERRCODE = '22023';
  END;
  UPDATE platform_ai_price_holds x SET status = 'superseded', resolved_at = now()
    WHERE x.provider = 'openrouter' AND x.model = mdl AND x.kind = 'chat' AND x.status = 'open';
  PERFORM crm_platform_audit('ai-price-refresh@system.bodhinox', 'ai_price.refreshed', NULL, left('openrouter:' || mdl || ':chat', 200),
    'Daily OpenRouter price refresh',
    jsonb_build_object('provider', rec.provider, 'model', rec.model, 'kind', rec.kind,
      'input_micro_usd_per_mtok', rec.input_micro_usd_per_mtok, 'output_micro_usd_per_mtok', rec.output_micro_usd_per_mtok,
      'effective_from', rec.effective_from,
      'before', jsonb_build_object('input_micro_usd_per_mtok', old_in, 'output_micro_usd_per_mtok', old_out,
        'source', cur.source, 'effective_from', cur.effective_from)));
  RETURN 'applied';
END $$;
REVOKE ALL ON FUNCTION platform_ai_price_refresh(text, bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_ai_price_refresh(text, bigint, bigint) TO bodhinox_worker;

-- ------------------------------------------------------------------ console
-- The changes waiting for approval, oldest first. current_* is the price in effect now.
CREATE FUNCTION crm_platform_ai_price_holds()
RETURNS TABLE(id uuid, provider text, model text, kind text, current_input_micro_usd_per_mtok bigint, current_output_micro_usd_per_mtok bigint,
  proposed_input_micro_usd_per_mtok bigint, proposed_output_micro_usd_per_mtok bigint, first_seen_at timestamptz, last_seen_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT h.id, h.provider, h.model, h.kind, COALESCE(p.input_micro_usd_per_mtok, h.current_input_micro_usd_per_mtok),
    COALESCE(p.output_micro_usd_per_mtok, h.current_output_micro_usd_per_mtok),
    h.proposed_input_micro_usd_per_mtok, h.proposed_output_micro_usd_per_mtok, h.first_seen_at, h.last_seen_at
  FROM platform_ai_price_holds h
  LEFT JOIN LATERAL (SELECT x.input_micro_usd_per_mtok, x.output_micro_usd_per_mtok FROM platform_ai_model_prices x
    WHERE x.provider = h.provider AND x.model = h.model AND x.kind = h.kind AND x.effective_from <= now()
    ORDER BY x.effective_from DESC LIMIT 1) p ON true
  WHERE h.status = 'open'
  ORDER BY h.first_seen_at, h.id
  LIMIT 200
$$;
REVOKE ALL ON FUNCTION crm_platform_ai_price_holds() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_ai_price_holds() TO bodhinox_platform;

-- Approve (the proposal becomes the price from now on) or dismiss one open hold. p_input and p_output are the
-- numbers the admin was shown: if the proposal changed since, nothing is written. A proposal the daily job has not
-- seen for 48 hours (model gone, or the catalogue unreadable) may be out of date: it can be dismissed, not approved.
-- Refusals: reason_required, ai_price_hold_not_open, ai_price_hold_changed, ai_price_hold_stale, invalid_ai_price.
CREATE FUNCTION crm_platform_ai_price_hold_resolve(p_admin_email text, p_reason text, p_id uuid, p_approve boolean, p_input bigint, p_output bigint)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE reason text := trim(p_reason); email text := lower(trim(p_admin_email)); h platform_ai_price_holds%ROWTYPE;
  cur platform_ai_model_prices%ROWTYPE; found_row boolean; before jsonb;
BEGIN
  IF reason IS NULL OR char_length(reason) < 10 OR char_length(reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_approve IS NULL THEN RAISE EXCEPTION 'invalid_ai_price' USING ERRCODE = '22023'; END IF;
  -- The per-model lock first, then the row: the order the refresh takes them in, so the two cannot deadlock.
  SELECT * INTO h FROM platform_ai_price_holds x WHERE x.id = p_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'ai_price_hold_not_open' USING ERRCODE = '22023'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('platform_ai_price:' || h.provider || ':' || h.model || ':' || h.kind));
  SELECT * INTO h FROM platform_ai_price_holds x WHERE x.id = p_id FOR UPDATE;
  IF NOT FOUND OR h.status <> 'open' THEN RAISE EXCEPTION 'ai_price_hold_not_open' USING ERRCODE = '22023'; END IF;
  IF p_input IS DISTINCT FROM h.proposed_input_micro_usd_per_mtok OR p_output IS DISTINCT FROM h.proposed_output_micro_usd_per_mtok THEN
    RAISE EXCEPTION 'ai_price_hold_changed' USING ERRCODE = '22023';
  END IF;
  IF p_approve AND h.last_seen_at < now() - interval '48 hours' THEN
    RAISE EXCEPTION 'ai_price_hold_stale' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO cur FROM platform_ai_model_prices x WHERE x.provider = h.provider AND x.model = h.model AND x.kind = h.kind
    AND x.effective_from <= now() ORDER BY x.effective_from DESC LIMIT 1;
  found_row := FOUND;
  before := CASE WHEN found_row THEN jsonb_build_object('input_micro_usd_per_mtok', cur.input_micro_usd_per_mtok,
    'output_micro_usd_per_mtok', cur.output_micro_usd_per_mtok, 'source', cur.source, 'effective_from', cur.effective_from) END;

  IF p_approve AND (NOT found_row OR cur.input_micro_usd_per_mtok <> p_input OR cur.output_micro_usd_per_mtok <> p_output) THEN
    BEGIN
      INSERT INTO platform_ai_model_prices(provider, model, kind, input_micro_usd_per_mtok, output_micro_usd_per_mtok, effective_from, source)
        VALUES (h.provider, h.model, h.kind, p_input, p_output, now(), 'openrouter');
    EXCEPTION WHEN check_violation OR not_null_violation OR unique_violation THEN
      RAISE EXCEPTION 'invalid_ai_price' USING ERRCODE = '22023';
    END;
  END IF;
  UPDATE platform_ai_price_holds x SET status = CASE WHEN p_approve THEN 'approved' ELSE 'dismissed' END, resolved_at = now(), resolved_by = email
    WHERE x.id = h.id;
  PERFORM crm_platform_audit(email, CASE WHEN p_approve THEN 'ai_price.hold_approved' ELSE 'ai_price.hold_dismissed' END, NULL,
    left(h.provider || ':' || h.model || ':' || h.kind, 200), reason,
    jsonb_build_object('provider', h.provider, 'model', h.model, 'kind', h.kind, 'input_micro_usd_per_mtok', p_input,
      'output_micro_usd_per_mtok', p_output, 'before', before));
  RETURN jsonb_build_object('approved', p_approve);
END $$;
REVOKE ALL ON FUNCTION crm_platform_ai_price_hold_resolve(text, text, uuid, boolean, bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_ai_price_hold_resolve(text, text, uuid, boolean, bigint, bigint) TO bodhinox_platform;

COMMIT;
