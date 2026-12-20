-- v1.4-f: a proven shop address is checked again every day. Inert while SHOP_CUSTOM_DOMAIN_ENABLED is off.
--
-- New status 'stopped': the TXT record was definitely gone (or different) at two checks, at least five hours apart. A stopped address
-- opens nothing (every lookup asks for 'active') and blocks nobody (the unique index covers verified and active), but it keeps its
-- row, so that the seller and staff see why, and the seller can prove it again.
--
-- The worker's row policy stays as it is (pending rows only). Proven rows change only through shop_domain_recheck, one step at a
-- time: verified or active -> stopped, and stopped -> verified once the record is back. It never sets 'active': staff do.
-- shop_domains is empty or tiny (the feature was never on). If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270223400120_shop_domain_recheck.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- The first check that definitely missed the record; NULL while the record is there.
ALTER TABLE shop_domains ADD COLUMN missed_at timestamptz;
ALTER TABLE shop_domains DROP CONSTRAINT shop_domains_status_check; -- additive-exception: replaced by a wider list in the next statement
ALTER TABLE shop_domains ADD CONSTRAINT shop_domains_status_check -- additive-exception: a handful of rows, checked in no time
  CHECK (status IN ('pending','verified','active','stopped','removing'));

-- One answer of the DNS about a proven address of the caller's workspace. The caller leaves out a DNS error: it proves nothing.
-- 'kept' the record is there; 'missed' first miss, or the second one came too soon; 'stopped'; 'verified' a stopped one was proven
-- again; 'taken' somebody else proved it meanwhile; 'gone' the row is not a proven one any more (removed, other token).
-- The row lock makes it wait for a staff step or a removal in progress, and the other way round.
CREATE FUNCTION shop_domain_recheck(p_id uuid, p_token text, p_result text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE d shop_domains%ROWTYPE; after_status text;
BEGIN
  IF p_result IS NULL OR p_result NOT IN ('found','not_found','mismatch') THEN RAISE EXCEPTION 'invalid_recheck_result' USING ERRCODE = '22023'; END IF;
  SELECT * INTO d FROM shop_domains WHERE id = p_id AND account_id = app_account_id() AND token = p_token
    AND status IN ('verified','active','stopped') FOR UPDATE;
  IF NOT FOUND THEN RETURN 'gone'; END IF;

  IF p_result = 'found' AND d.status <> 'stopped' THEN
    UPDATE shop_domains SET missed_at = NULL, check_error = NULL, last_checked_at = now() WHERE id = d.id;
    RETURN 'kept';
  ELSIF p_result = 'found' THEN
    BEGIN
      UPDATE shop_domains SET status = 'verified', verified_at = now(), missed_at = NULL, check_error = NULL, last_checked_at = now() WHERE id = d.id;
    EXCEPTION WHEN unique_violation THEN
      UPDATE shop_domains SET check_error = 'taken', last_checked_at = now() WHERE id = d.id;
      RETURN 'taken';
    END;
    after_status := 'verified';
  ELSIF d.status = 'stopped' THEN
    UPDATE shop_domains SET check_error = p_result, last_checked_at = now() WHERE id = d.id;
    RETURN 'stopped';
  ELSIF d.missed_at IS NULL OR d.missed_at > now() - interval '5 hours' THEN
    UPDATE shop_domains SET missed_at = COALESCE(missed_at, now()), check_error = p_result, last_checked_at = now() WHERE id = d.id;
    RETURN 'missed';
  ELSE
    UPDATE shop_domains SET status = 'stopped', activated_at = NULL, check_error = p_result, last_checked_at = now() WHERE id = d.id;
    after_status := 'stopped';
  END IF;

  INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES (d.account_id, NULL, 'shop_domain.' || CASE after_status WHEN 'stopped' THEN 'stopped' ELSE 'proven_again' END, d.id::text,
      jsonb_build_object('hostname', d.hostname, 'from', d.status, 'to', after_status, 'txt_record', p_result));
  RETURN after_status;
END $$;
REVOKE ALL ON FUNCTION shop_domain_recheck(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shop_domain_recheck(uuid, text, text) TO bodhinox_worker;

-- The addresses the daily check asks about, across workspaces (ids only).
CREATE FUNCTION crm_shop_domains_to_recheck() RETURNS TABLE(account_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.account_id, d.id FROM shop_domains d WHERE d.status IN ('verified','active')
$$;
REVOKE ALL ON FUNCTION crm_shop_domains_to_recheck() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_shop_domains_to_recheck() TO bodhinox_worker;

-- The console list also says why an address was stopped. Ordered by the day it was proven: the daily check changes updated_at.
DROP FUNCTION crm_platform_shop_domains(); -- additive-exception: recreated below with two more columns; read by name, console only
CREATE FUNCTION crm_platform_shop_domains()
RETURNS TABLE(id uuid, account_id uuid, account_name text, handle text, hostname text, status text, cname_target text,
  provider_txt_name text, provider_txt_value text, created_at timestamptz, verified_at timestamptz, activated_at timestamptz,
  updated_at timestamptz, live_elsewhere boolean, check_error text, last_checked_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.id, d.account_id, a.name, s.handle, d.hostname, d.status, d.cname_target, d.provider_txt_name, d.provider_txt_value,
    d.created_at, d.verified_at, d.activated_at, d.updated_at,
    EXISTS (SELECT 1 FROM shop_domains o WHERE o.hostname = d.hostname AND o.id <> d.id AND o.status IN ('verified','active')),
    d.check_error, d.last_checked_at
  FROM shop_domains d JOIN accounts a ON a.id = d.account_id LEFT JOIN shop_storefronts s ON s.account_id = d.account_id
  WHERE d.status <> 'pending'
  ORDER BY CASE d.status WHEN 'removing' THEN 0 WHEN 'stopped' THEN 1 WHEN 'verified' THEN 2 ELSE 3 END, d.verified_at, d.id
  LIMIT 500
$$;
REVOKE ALL ON FUNCTION crm_platform_shop_domains() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_shop_domains() TO bodhinox_platform;

-- Unchanged, except that staff can release a stopped address too (the shop was abandoned).
CREATE OR REPLACE FUNCTION crm_platform_shop_domain_set(p_id uuid, p_admin_email text, p_action text, p_reason text, p_cname text,
  p_txt_name text, p_txt_value text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE d shop_domains%ROWTYPE; email text := lower(trim(p_admin_email)); reason text := NULLIF(trim(p_reason), '');
  cname text := rtrim(lower(trim(p_cname)), '.'); txt_name text := NULLIF(rtrim(trim(p_txt_name), '.'), '');
  txt_value text := NULLIF(trim(p_txt_value), ''); after_status text; detail jsonb; audit_id uuid; shop_handle text;
BEGIN
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  SELECT * INTO d FROM shop_domains WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_shop_domain' USING ERRCODE = '22023'; END IF;
  after_status := d.status;

  IF p_action = 'records' THEN
    IF d.status NOT IN ('verified','active') THEN RAISE EXCEPTION 'shop_domain_state' USING ERRCODE = '22023'; END IF;
    IF cname IS NULL OR char_length(cname) > 253 OR cname !~ '^([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$'
       OR (txt_name IS NULL) <> (txt_value IS NULL) OR char_length(txt_name) > 253 OR char_length(txt_value) > 500 THEN
      RAISE EXCEPTION 'invalid_shop_domain_records' USING ERRCODE = '22023';
    END IF;
    UPDATE shop_domains SET cname_target = cname, provider_txt_name = txt_name, provider_txt_value = txt_value WHERE id = p_id;
  ELSIF p_action = 'activate' THEN
    IF d.status <> 'verified' THEN RAISE EXCEPTION 'shop_domain_state' USING ERRCODE = '22023'; END IF;
    IF d.cname_target IS NULL THEN RAISE EXCEPTION 'invalid_shop_domain_records' USING ERRCODE = '22023'; END IF;
    after_status := 'active';
    UPDATE shop_domains SET status = 'active', activated_at = now() WHERE id = p_id;
  ELSIF p_action IN ('deactivate','release') THEN
    -- release: the workspace no longer owns the name (or was abandoned), so its proven claim must stop blocking the real owner.
    IF d.status <> 'active' AND NOT (p_action = 'release' AND d.status IN ('verified','stopped')) THEN RAISE EXCEPTION 'shop_domain_state' USING ERRCODE = '22023'; END IF;
    IF reason IS NULL OR char_length(reason) < 10 OR char_length(reason) > 500 THEN
      RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
    END IF;
    after_status := CASE p_action WHEN 'release' THEN 'removing' ELSE 'verified' END;
    UPDATE shop_domains SET status = after_status, activated_at = NULL WHERE id = p_id;
  ELSIF p_action = 'purge' THEN
    IF d.status <> 'removing' THEN RAISE EXCEPTION 'shop_domain_state' USING ERRCODE = '22023'; END IF;
    after_status := 'purged';
    DELETE FROM shop_domains WHERE id = p_id;
  ELSE
    RAISE EXCEPTION 'shop_domain_state' USING ERRCODE = '22023';
  END IF;

  detail := jsonb_build_object('hostname', d.hostname, 'from', d.status, 'to', after_status);
  INSERT INTO platform_audit_log(admin_email, action, target_account_id, target_ref, reason, detail)
    VALUES (email, 'shop_domain.' || p_action, d.account_id, d.id::text, left(reason, 1000), detail)
    RETURNING id INTO audit_id;
  IF p_action <> 'records' THEN
    INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES (d.account_id, NULL, 'shop_domain.' || p_action, d.id::text,
        jsonb_build_object('platform_admin_email', email, 'platform_audit_id', audit_id) || detail);
  END IF;
  SELECT s.handle INTO shop_handle FROM shop_storefronts s WHERE s.account_id = d.account_id;
  RETURN jsonb_build_object('id', d.id, 'account_id', d.account_id, 'hostname', d.hostname, 'handle', shop_handle, 'status', after_status);
END $$;
REVOKE ALL ON FUNCTION crm_platform_shop_domain_set(uuid, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_shop_domain_set(uuid, text, text, text, text, text, text) TO bodhinox_platform;

COMMIT;
