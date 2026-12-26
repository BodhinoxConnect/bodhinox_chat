-- ca3-d1: complaints about AI calls that reach us, for the platform console, and the do-not-call entries only our staff can make and take out.
--
-- crm_platform_voice_complaints: every workspace's complaints, codes and dates only.
-- crm_platform_voice_complaint_add, crm_platform_voice_complaint_close, crm_platform_voice_dnc_remove: each needs a reason and writes both audit
--   rows. A phone number goes in and never comes out: not in an answer, an audit row or an error. These functions run as the owner of the
--   tables, for whom PostgreSQL writes the row into the detail of an error, so the form is checked first and a double is no error.
-- Refusals are fixed codes with ERRCODE 22023: unknown_account, reason_required, reason_has_number, invalid_phone, invalid_voice_complaint,
--   unknown_voice_complaint, voice_complaint_closed.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421100800_voice_complaint_functions.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- One JSON object. total: all that fit. items: the open ones first, oldest first, then the newest closed ones; 1 to 100 of them.
CREATE FUNCTION crm_platform_voice_complaints(p_open_only boolean, p_limit integer, p_offset integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM voice_complaints c WHERE c.closed_at IS NULL OR NOT COALESCE(p_open_only, false)),
    'items', (SELECT COALESCE(jsonb_agg(to_jsonb(q) - 'place' ORDER BY q.place), '[]'::jsonb) FROM (
      SELECT row_number() OVER (ORDER BY c.closed_at IS NOT NULL, c.closed_at DESC, c.created_at, c.id) AS place,
        c.id, c.account_id, a.name AS account_name, c.kind, c.source, c.by_staff, c.call_id IS NOT NULL AS has_call, c.created_at, c.closed_at, c.result
      FROM voice_complaints c JOIN accounts a ON a.id = c.account_id
      WHERE c.closed_at IS NULL OR NOT COALESCE(p_open_only, false)
      ORDER BY place LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100) OFFSET GREATEST(COALESCE(p_offset, 0), 0)) q))
$$;
REVOKE ALL ON FUNCTION crm_platform_voice_complaints(boolean, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_complaints(boolean, integer, integer) TO bodhinox_platform;

-- Writes a complaint down; returns its id. With a number (in the list's one spelling), the number is on the list afterwards in a way the
-- workspace cannot undo: an entry it could remove gives way to one with source 'complaint', which keeps the call. A hidden one stays as it is,
-- as the workspace cannot reach it. The audit row names the entry that counts now, never the number.
-- Lock order: accounts, the call of the entry, the entry, as a wish in a call does it. Only when another entry comes in between is its call locked
-- after the entry; should that ever be a deadlock, nothing is written and staff try again.
CREATE FUNCTION crm_platform_voice_complaint_add(p_account uuid, p_kind text, p_source text, p_phone text, p_admin_email text, p_reason text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE email text := lower(trim(p_admin_email)); complaint uuid; entry_call uuid; entry uuid; replaced boolean := false;
BEGIN
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_reason IS NULL OR char_length(trim(p_reason)) < 10 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('unwanted_call', 'ai_not_said', 'wrong_information', 'privacy', 'other')
     OR p_source IS NULL OR p_source NOT IN ('caller', 'operator', 'authority', 'other') THEN
    RAISE EXCEPTION 'invalid_voice_complaint' USING ERRCODE = '22023';
  END IF;
  IF p_phone !~ '^[1-9][0-9]{6,14}$' OR p_phone ~ '^910[1-9][0-9]{9}$' THEN RAISE EXCEPTION 'invalid_phone' USING ERRCODE = '22023'; END IF;
  -- The reason is kept in the audit trail. The last 8 digits are the number too, whatever stands before them.
  IF regexp_replace(p_reason, '[^0-9]', '', 'g') LIKE '%' || right(p_phone, 8) || '%' THEN
    RAISE EXCEPTION 'reason_has_number' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM accounts a WHERE a.id = p_account FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_account' USING ERRCODE = '22023'; END IF;
  INSERT INTO voice_complaints(account_id, kind, source, by_staff) VALUES (p_account, p_kind, p_source, true) RETURNING id INTO complaint;
  -- Again when an entry of somebody else came in between: it may be one that the workspace can remove.
  WHILE p_phone IS NOT NULL LOOP
    PERFORM 1 FROM voice_calls c WHERE c.account_id = p_account AND c.id = (SELECT e.call_id FROM voice_dnc_entries e
      WHERE e.account_id = p_account AND e.phone_number = p_phone AND e.removed_at IS NULL) FOR KEY SHARE;
    UPDATE voice_dnc_entries e SET removed_at = now()
      WHERE e.account_id = p_account AND e.phone_number = p_phone AND e.removed_at IS NULL AND e.erased_at IS NULL AND e.source <> 'complaint'
      RETURNING e.call_id INTO entry_call;
    replaced := replaced OR FOUND;
    INSERT INTO voice_dnc_entries(account_id, phone_number, source, call_id) VALUES (p_account, p_phone, 'complaint', entry_call)
      ON CONFLICT (account_id, phone_number) WHERE removed_at IS NULL DO NOTHING;
    SELECT e.id INTO entry FROM voice_dnc_entries e WHERE e.account_id = p_account AND e.phone_number = p_phone
      AND e.removed_at IS NULL AND (e.source = 'complaint' OR e.erased_at IS NOT NULL);
    EXIT WHEN FOUND;
  END LOOP;
  PERFORM crm_platform_audit(email, 'voice.complaint.recorded', p_account, complaint::text, trim(p_reason),
    jsonb_build_object('kind', p_kind, 'source', p_source, 'number_given', p_phone IS NOT NULL, 'entry_id', entry, 'replaced', replaced));
  RETURN complaint;
END $$;
REVOKE ALL ON FUNCTION crm_platform_voice_complaint_add(uuid, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_complaint_add(uuid, text, text, text, text, text) TO bodhinox_platform;

-- Closes any complaint of that workspace, its own ones too. False when it was closed with this result already; another result is refused.
CREATE FUNCTION crm_platform_voice_complaint_close(p_account uuid, p_complaint uuid, p_result text, p_admin_email text, p_reason text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE email text := lower(trim(p_admin_email)); cur voice_complaints%ROWTYPE;
BEGIN
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_reason IS NULL OR char_length(trim(p_reason)) < 10 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF p_result IS NULL OR p_result NOT IN ('solved', 'not_ours', 'not_true') THEN RAISE EXCEPTION 'invalid_voice_complaint' USING ERRCODE = '22023'; END IF;
  PERFORM 1 FROM accounts a WHERE a.id = p_account FOR KEY SHARE;
  SELECT * INTO cur FROM voice_complaints c WHERE c.account_id = p_account AND c.id = p_complaint FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_voice_complaint' USING ERRCODE = '22023'; END IF;
  IF cur.result = p_result THEN RETURN false; END IF;
  IF cur.closed_at IS NOT NULL THEN RAISE EXCEPTION 'voice_complaint_closed' USING ERRCODE = '22023'; END IF;
  UPDATE voice_complaints c SET closed_at = now(), result = p_result WHERE c.account_id = p_account AND c.id = p_complaint;
  PERFORM crm_platform_audit(email, 'voice.complaint.closed', p_account, p_complaint::text, trim(p_reason),
    jsonb_build_object('result', p_result, 'by_staff', cur.by_staff));
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION crm_platform_voice_complaint_close(uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_complaint_close(uuid, uuid, text, text, text) TO bodhinox_platform;

-- Takes a number off the list after the person asked for it in writing: the only way for an entry after a complaint, and for a hidden one.
-- False when the number does not count there.
CREATE FUNCTION crm_platform_voice_dnc_remove(p_account uuid, p_phone text, p_admin_email text, p_reason text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE email text := lower(trim(p_admin_email)); entry voice_dnc_entries%ROWTYPE;
BEGIN
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_reason IS NULL OR char_length(trim(p_reason)) < 10 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF p_phone IS NULL OR p_phone !~ '^[1-9][0-9]{6,14}$' OR p_phone ~ '^910[1-9][0-9]{9}$' THEN RAISE EXCEPTION 'invalid_phone' USING ERRCODE = '22023'; END IF;
  IF regexp_replace(p_reason, '[^0-9]', '', 'g') LIKE '%' || right(p_phone, 8) || '%' THEN
    RAISE EXCEPTION 'reason_has_number' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM accounts a WHERE a.id = p_account FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_account' USING ERRCODE = '22023'; END IF;
  LOOP
    UPDATE voice_dnc_entries e SET removed_at = now()
      WHERE e.account_id = p_account AND e.phone_number = p_phone AND e.removed_at IS NULL RETURNING * INTO entry;
    EXIT WHEN FOUND;
    -- A complaint can have put its own entry in the place of the one we waited for. That one counts now.
    IF NOT EXISTS (SELECT 1 FROM voice_dnc_entries e WHERE e.account_id = p_account AND e.phone_number = p_phone AND e.removed_at IS NULL) THEN RETURN false; END IF;
  END LOOP;
  PERFORM crm_platform_audit(email, 'voice.dnc.removed', p_account, entry.id::text, trim(p_reason),
    jsonb_build_object('source', entry.source, 'hidden', entry.erased_at IS NOT NULL));
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION crm_platform_voice_dnc_remove(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_voice_dnc_remove(uuid, text, text, text) TO bodhinox_platform;
COMMIT;
