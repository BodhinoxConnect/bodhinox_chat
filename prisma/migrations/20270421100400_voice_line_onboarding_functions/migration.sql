-- ca3-b: functions for phone numbers of outside workspaces, and the check of the rows allowed in the four migrations before.
--
-- For the app and the worker: crm_voice_number_price(time), the monthly price that counted then; no row means no price was set, so no rent.
-- For the worker: crm_accounts_for_voice_rent(), crm_accounts_for_voice_line_check() and crm_voice_number_is_line(number).
-- For the platform console: crm_platform_voice_lines(), crm_platform_voice_line_request_set, crm_platform_voice_provider_link,
--   crm_platform_voice_declaration_set (super admins only), crm_platform_voice_number_price_set and crm_platform_voice_number_prices().
--   Every change needs a reason and writes the platform audit row. The ids at the phone company stand in its detail only, which no workspace
--   reads; no phone number stands in any of it.
-- Refusals are fixed codes with ERRCODE 22023: unknown_account, reason_required, invalid_voice_price, voice_price_in_past,
--   unknown_voice_line_request, invalid_voice_line_request, voice_line_request_move, invalid_provider_id, provider_id_in_use,
--   platform_forbidden, unknown_voice_line, invalid_voice_declaration, voice_declaration_exists, unknown_voice_declaration.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421100400_voice_line_onboarding_functions.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION crm_voice_number_price(p_at timestamptz) RETURNS bigint
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
  SELECT r.paise FROM voice_rate_cards r WHERE r.item = 'number_month' AND r.valid_from <= p_at
  ORDER BY r.valid_from DESC, r.created_at DESC, r.id LIMIT 1
$$;
REVOKE ALL ON FUNCTION crm_voice_number_price(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_voice_number_price(timestamptz) TO bodhinox_app, bodhinox_worker;

-- Workspaces with a live line that is due in India time, or will be within 3 days: the first notice goes out 3 days before.
CREATE FUNCTION crm_accounts_for_voice_rent() RETURNS TABLE (account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT DISTINCT l.account_id FROM voice_lines l
  WHERE l.deleted_at IS NULL AND l.rent_paid_to <= (now() AT TIME ZONE 'Asia/Kolkata')::date + 3
$$;
REVOKE ALL ON FUNCTION crm_accounts_for_voice_rent() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_accounts_for_voice_rent() TO bodhinox_worker;

-- Workspaces to look up at the phone company. open_request: an open request whose workspace is linked there, to look at more often. The
-- others have a live line, or a removed one the phone company may still have.
CREATE FUNCTION crm_accounts_for_voice_line_check() RETURNS TABLE (account_id uuid, open_request boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT x.account_id, bool_or(x.open_request) FROM (
    SELECT r.account_id, true AS open_request FROM voice_line_requests r
    JOIN voice_provider_accounts p ON p.account_id = r.account_id AND p.subaccount_id IS NOT NULL
    WHERE r.closed_at IS NULL
    UNION ALL
    SELECT l.account_id, false FROM voice_lines l WHERE l.deleted_at IS NULL OR l.provider_released_at IS NULL) x
  GROUP BY x.account_id
$$;
REVOKE ALL ON FUNCTION crm_accounts_for_voice_line_check() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_accounts_for_voice_line_check() TO bodhinox_worker;

-- A call must never be forwarded to a line of ours, of any workspace. A removed line counts until the phone company no longer has it.
CREATE FUNCTION crm_voice_number_is_line(p_phone_number text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM voice_lines l WHERE l.phone_number = p_phone_number AND (l.deleted_at IS NULL OR l.provider_released_at IS NULL))
$$;
REVOKE ALL ON FUNCTION crm_voice_number_is_line(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_voice_number_is_line(text) TO bodhinox_worker;

-- Staff move a request to 'checking', 'needs_customer' or 'rejected'; the last two need a reason code. 'approved' comes from the phone
-- company's answer and 'connected' from the operator command, both on the worker; 'cancelled' is the customer's. The order of the steps is
-- in the table's trigger. False when nothing changed. Lock order: accounts, then the request.
CREATE FUNCTION crm_platform_voice_line_request_set(p_request uuid, p_status text, p_reason_code text, p_admin_email text, p_reason text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE email text := lower(trim(p_admin_email)); cur voice_line_requests%ROWTYPE;
BEGIN
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_reason IS NULL OR char_length(trim(p_reason)) < 10 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF p_status IS NULL OR p_status NOT IN ('checking', 'needs_customer', 'rejected') OR (p_status = 'checking') <> (p_reason_code IS NULL)
     OR p_reason_code !~ '^[a-z_]{1,40}$' THEN
    RAISE EXCEPTION 'invalid_voice_line_request' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM accounts a WHERE a.id = (SELECT r.account_id FROM voice_line_requests r WHERE r.id = p_request) FOR KEY SHARE;
  SELECT * INTO cur FROM voice_line_requests r WHERE r.id = p_request FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_voice_line_request' USING ERRCODE = '22023'; END IF;
  IF cur.status = p_status AND cur.reason_code IS NOT DISTINCT FROM p_reason_code THEN RETURN false; END IF;
  -- A closed request keeps its reason too.
  IF cur.closed_at IS NOT NULL THEN RAISE EXCEPTION 'voice_line_request_move' USING ERRCODE = '22023'; END IF;
  UPDATE voice_line_requests r SET status = p_status, reason_code = p_reason_code WHERE r.id = p_request;
  PERFORM crm_platform_audit(email, 'voice_line.request_set', cur.account_id, p_request::text, trim(p_reason),
    jsonb_build_object('before', cur.status, 'after', p_status, 'reason_code', p_reason_code));
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION crm_platform_voice_line_request_set(uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_line_request_set(uuid, text, text, text, text) TO bodhinox_platform;

-- Ties a workspace to its sub-account and, when there is one already, its application. New ids are unproven, so what was known about the old
-- ones is forgotten. Without ids the tie is undone, so ids given to the wrong workspace can go to the right one. False when nothing changed.
-- provider_id_in_use never says which workspace has an id.
CREATE FUNCTION crm_platform_voice_provider_link(p_account uuid, p_subaccount text, p_compliance text, p_admin_email text, p_reason text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE email text := lower(trim(p_admin_email)); cur voice_provider_accounts%ROWTYPE;
BEGIN
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_reason IS NULL OR char_length(trim(p_reason)) < 10 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF p_subaccount !~ '^[A-Za-z0-9]{8,40}$' OR p_compliance !~ '^[A-Za-z0-9-]{8,64}$' OR (p_subaccount IS NULL AND p_compliance IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid_provider_id' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM accounts a WHERE a.id = p_account FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_account' USING ERRCODE = '22023'; END IF;
  SELECT * INTO cur FROM voice_provider_accounts p WHERE p.account_id = p_account FOR UPDATE;
  IF cur.subaccount_id IS NOT DISTINCT FROM p_subaccount AND cur.compliance_id IS NOT DISTINCT FROM p_compliance THEN RETURN false; END IF;
  BEGIN
    INSERT INTO voice_provider_accounts(account_id, subaccount_id, compliance_id) VALUES (p_account, p_subaccount, p_compliance)
      ON CONFLICT (account_id) DO UPDATE SET subaccount_id = EXCLUDED.subaccount_id, compliance_id = EXCLUDED.compliance_id,
        kyc_status = 'unknown', checked_at = NULL, last_error = NULL;
  EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'provider_id_in_use' USING ERRCODE = '22023';
  END;
  PERFORM crm_platform_audit(email, 'voice_line.linked', p_account, p_account::text, trim(p_reason),
    jsonb_build_object('before', jsonb_build_object('subaccount_id', cur.subaccount_id, 'compliance_id', cur.compliance_id),
      'after', jsonb_build_object('subaccount_id', p_subaccount, 'compliance_id', p_compliance)));
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION crm_platform_voice_provider_link(uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_provider_link(uuid, text, text, text, text) TO bodhinox_platform;

-- Records that a line was declared for outgoing calls, or withdraws that (without date and reference). Super admins only, checked here again
-- as crm_platform_staff_set_role does it: the owners of PLATFORM_ADMIN_EMAILS are not in platform_staff, so the server says with
-- p_actor_is_owner that the signed-in person is one, never the browser; anyone else must still be an active super_admin. Returns the declaration.
CREATE FUNCTION crm_platform_voice_declaration_set(p_line uuid, p_declared_on date, p_reference text, p_withdraw boolean, p_admin_email text,
  p_reason text, p_actor_is_owner boolean) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE actor text := lower(trim(p_admin_email)); ref text := btrim(p_reference); line_account uuid; removed boolean; result uuid;
BEGIN
  IF actor IS NULL OR actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_reason IS NULL OR char_length(trim(p_reason)) < 10 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('platform_staff'));
  IF NOT COALESCE(p_actor_is_owner, false) AND NOT EXISTS (SELECT 1 FROM platform_staff s
      WHERE s.removed_at IS NULL AND lower(s.email) = actor AND s.role = 'super_admin') THEN
    RAISE EXCEPTION 'platform_forbidden' USING ERRCODE = '22023';
  END IF;
  IF p_withdraw IS NULL OR (p_withdraw AND (p_declared_on IS NOT NULL OR ref IS NOT NULL)) OR (NOT p_withdraw AND (p_declared_on IS NULL
     OR p_declared_on > (now() AT TIME ZONE 'Asia/Kolkata')::date OR ref IS NULL OR char_length(ref) NOT BETWEEN 1 AND 120)) THEN
    RAISE EXCEPTION 'invalid_voice_declaration' USING ERRCODE = '22023';
  END IF;
  -- The workspace first, as a purge does.
  PERFORM 1 FROM accounts a WHERE a.id = (SELECT l.account_id FROM voice_lines l WHERE l.id = p_line) FOR KEY SHARE;
  SELECT l.account_id, l.deleted_at IS NOT NULL INTO line_account, removed FROM voice_lines l WHERE l.id = p_line;
  IF NOT FOUND OR (removed AND NOT p_withdraw) THEN RAISE EXCEPTION 'unknown_voice_line' USING ERRCODE = '22023'; END IF;
  IF p_withdraw THEN
    UPDATE voice_line_declarations d SET withdrawn_at = now(), withdrawn_by_email = actor
      WHERE d.account_id = line_account AND d.line_id = p_line AND d.withdrawn_at IS NULL RETURNING d.id INTO result;
    IF NOT FOUND THEN RAISE EXCEPTION 'unknown_voice_declaration' USING ERRCODE = '22023'; END IF;
  ELSE
    INSERT INTO voice_line_declarations(account_id, line_id, declared_on, reference, recorded_by_email)
      VALUES (line_account, p_line, p_declared_on, ref, actor)
      ON CONFLICT (account_id, line_id) WHERE withdrawn_at IS NULL DO NOTHING RETURNING id INTO result;
    IF NOT FOUND THEN RAISE EXCEPTION 'voice_declaration_exists' USING ERRCODE = '22023'; END IF;
  END IF;
  PERFORM crm_platform_audit(actor, CASE WHEN p_withdraw THEN 'voice_line.declaration_withdrawn' ELSE 'voice_line.declared' END, line_account,
    p_line::text, trim(p_reason), jsonb_build_object('declaration_id', result, 'declared_on', p_declared_on, 'reference', ref));
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION crm_platform_voice_declaration_set(uuid, date, text, boolean, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_declaration_set(uuid, date, text, boolean, text, text, boolean) TO bodhinox_platform;

-- As crm_platform_voice_price_set, for one number and month.
CREATE FUNCTION crm_platform_voice_number_price_set(p_paise bigint, p_valid_from timestamptz, p_admin_email text, p_reason text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE email text := lower(trim(p_admin_email)); start_at timestamptz := COALESCE(p_valid_from, now()); price_id uuid;
BEGIN
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_reason IS NULL OR char_length(trim(p_reason)) < 10 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF p_paise IS NULL OR p_paise NOT BETWEEN 1 AND 100000 THEN RAISE EXCEPTION 'invalid_voice_price' USING ERRCODE = '22023'; END IF;
  IF start_at < now() THEN RAISE EXCEPTION 'voice_price_in_past' USING ERRCODE = '22023'; END IF;
  INSERT INTO voice_rate_cards(item, paise, valid_from, created_by_email) VALUES ('number_month', p_paise, start_at, email) RETURNING id INTO price_id;
  PERFORM crm_platform_audit(email, 'voice_number_price.set', NULL, price_id::text, trim(p_reason), jsonb_build_object('paise', p_paise, 'valid_from', start_at));
  RETURN price_id;
END $$;
REVOKE ALL ON FUNCTION crm_platform_voice_number_price_set(bigint, timestamptz, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_number_price_set(bigint, timestamptz, text, text) TO bodhinox_platform;

-- Newest start first. current: the price a month beginning now would get; the ones above it have not started yet.
CREATE FUNCTION crm_platform_voice_number_prices()
RETURNS TABLE (id uuid, paise bigint, valid_from timestamptz, created_by_email text, created_at timestamptz, current boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT r.id, r.paise, r.valid_from, r.created_by_email, r.created_at,
    r.valid_from <= now() AND row_number() OVER (PARTITION BY r.valid_from <= now() ORDER BY r.valid_from DESC, r.created_at DESC, r.id) = 1
  FROM voice_rate_cards r WHERE r.item = 'number_month'
  ORDER BY r.valid_from DESC, r.created_at DESC, r.id LIMIT 100
$$;
REVOKE ALL ON FUNCTION crm_platform_voice_number_prices() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_number_prices() TO bodhinox_platform;

-- One JSON object. requests: every open one, oldest first, then the newest closed ones, 200 together. lines: the live ones and the removed ones
-- the phone company may still have, newest first, at most 500. provider: null without a link. Of a phone number only the last 4 digits.
CREATE FUNCTION crm_platform_voice_lines() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH providers AS (
    SELECT p.account_id, jsonb_build_object('subaccount_id', p.subaccount_id, 'compliance_id', p.compliance_id, 'kyc_status', p.kyc_status,
      'checked_at', p.checked_at, 'last_error', p.last_error) AS provider
    FROM voice_provider_accounts p WHERE p.subaccount_id IS NOT NULL
  )
  SELECT jsonb_build_object(
    'requests', (SELECT COALESCE(jsonb_agg(to_jsonb(q) - 'place' ORDER BY q.place), '[]'::jsonb) FROM (
      SELECT row_number() OVER (ORDER BY r.closed_at IS NOT NULL, r.closed_at DESC, r.created_at, r.id) AS place,
        r.id, r.account_id, a.name AS account_name, r.status, r.label, r.legal_name, r.document_type, r.area, r.reason_code, r.line_id,
        r.created_at, r.closed_at, p.provider
      FROM voice_line_requests r JOIN accounts a ON a.id = r.account_id LEFT JOIN providers p ON p.account_id = r.account_id
      ORDER BY place LIMIT 200) q),
    'lines', (SELECT COALESCE(jsonb_agg(to_jsonb(q) ORDER BY q.created_at DESC, q.id), '[]'::jsonb) FROM (
      SELECT l.id, l.account_id, a.name AS account_name, l.label, right(l.phone_number, 4) AS last4, l.status, l.fallback,
        COALESCE(l.forward_number = l.forward_allowed_number, false) AS forward_allowed,
        l.release_requested_at, l.rent_paid_to, l.created_at, l.deleted_at, p.provider,
        (SELECT jsonb_build_object('id', d.id, 'declared_on', d.declared_on, 'reference', d.reference, 'recorded_by_email', d.recorded_by_email,
            'created_at', d.created_at)
          FROM voice_line_declarations d WHERE d.account_id = l.account_id AND d.line_id = l.id AND d.withdrawn_at IS NULL) AS declaration
      FROM voice_lines l JOIN accounts a ON a.id = l.account_id LEFT JOIN providers p ON p.account_id = l.account_id
      WHERE l.deleted_at IS NULL OR l.provider_released_at IS NULL
      ORDER BY l.created_at DESC, l.id LIMIT 500) q))
$$;
REVOKE ALL ON FUNCTION crm_platform_voice_lines() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_lines() TO bodhinox_platform;

-- Reads and writes go on while the rows are checked.
ALTER TABLE voice_lines VALIDATE CONSTRAINT voice_lines_fallback_check, VALIDATE CONSTRAINT voice_lines_forward_number_check,
  VALIDATE CONSTRAINT voice_lines_forward_allowed_number_check;
ALTER TABLE voice_calls VALIDATE CONSTRAINT voice_calls_fallback_check;
ALTER TABLE voice_wallet_ledger VALIDATE CONSTRAINT voice_wallet_ledger_kind_check, VALIDATE CONSTRAINT voice_wallet_ledger_rent_check,
  VALIDATE CONSTRAINT voice_wallet_ledger_key_check;
ALTER TABLE billing_reconciliation_items VALIDATE CONSTRAINT billing_reconciliation_items_kind_check;
COMMIT;
