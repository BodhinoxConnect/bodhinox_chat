-- v1.4-f: a shop's own web address (shop.brand.com). Inert while SHOP_CUSTOM_DOMAIN_ENABLED is off.
--
-- shop_domains: one live row per workspace. pending (claimed) -> verified (the TXT record was found by the worker) ->
--   active (staff connected the address in the hosting console) ; removing = the seller took it off or staff released it, and
--   staff still have to delete it at the hosting side, then purge the row. Only a PROVEN host name is unique, so an unproven claim never
--   blocks its real owner.
--
-- Neither the app nor the worker role can set 'active': only crm_platform_shop_domain_set can.
-- New table and functions only. If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270223300000_shop_domains.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE shop_domains (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  hostname text NOT NULL CHECK (char_length(hostname) <= 253
    AND hostname ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$'),
  token text NOT NULL DEFAULT replace(gen_random_uuid()::text,'-','') CHECK (token ~ '^[0-9a-f]{32}$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','active','removing')),
  check_error text CHECK (check_error IN ('not_found','mismatch','dns_error','taken')),
  last_checked_at timestamptz,
  verified_at timestamptz,
  activated_at timestamptz,
  cname_target text CHECK (char_length(cname_target) <= 253),
  provider_txt_name text CHECK (char_length(provider_txt_name) <= 253),
  provider_txt_value text CHECK (char_length(provider_txt_value) <= 500),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id)
);
CREATE UNIQUE INDEX shop_domains_account_live_key ON shop_domains(account_id) WHERE status <> 'removing';
CREATE UNIQUE INDEX shop_domains_hostname_proven_key ON shop_domains(hostname) WHERE status IN ('verified','active');
CREATE TRIGGER set_updated_at BEFORE UPDATE ON shop_domains FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ================================================================ access
REVOKE ALL ON shop_domains FROM PUBLIC, bodhinox_app, bodhinox_worker, bodhinox_auth;
ALTER TABLE shop_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_domains FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON shop_domains FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY tenant_claim ON shop_domains FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND status = 'pending');
CREATE POLICY tenant_remove ON shop_domains FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND status = 'removing');
CREATE POLICY tenant_delete ON shop_domains FOR DELETE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin') AND status = 'pending');
CREATE POLICY worker_update ON shop_domains FOR UPDATE TO bodhinox_worker
  USING (account_id = app_account_id() AND status = 'pending')
  WITH CHECK (account_id = app_account_id() AND status IN ('pending','verified'));
-- FORCE RLS applies to the definer functions' owner too.
CREATE POLICY shop_domains_migration_owner ON shop_domains FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
GRANT SELECT, INSERT (account_id, hostname, created_by), UPDATE (status, updated_at), DELETE ON shop_domains TO bodhinox_app;
GRANT SELECT, UPDATE (status, check_error, last_checked_at, verified_at, updated_at) ON shop_domains TO bodhinox_worker;

-- ================================================================ lookups
-- The only cross-tenant lookups the public side needs: an active address to its published shop, and back.
CREATE FUNCTION resolve_shop_domain(p_hostname text) RETURNS TABLE(account_id uuid, handle text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.account_id, s.handle FROM shop_domains d JOIN shop_storefronts s ON s.account_id = d.account_id AND s.published
  WHERE d.hostname = p_hostname AND d.status = 'active'
$$;
REVOKE ALL ON FUNCTION resolve_shop_domain(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_shop_domain(text) TO bodhinox_worker;

CREATE FUNCTION resolve_shop_handle_domain(p_handle text) RETURNS TABLE(hostname text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.hostname FROM shop_storefronts s JOIN shop_domains d ON d.account_id = s.account_id AND d.status = 'active'
  WHERE s.handle = p_handle AND s.published
$$;
REVOKE ALL ON FUNCTION resolve_shop_handle_domain(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_shop_handle_domain(text) TO bodhinox_worker;

-- True when another workspace has proven this host name (never says which).
CREATE FUNCTION shop_domain_taken(p_hostname text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM shop_domains d WHERE d.hostname = p_hostname AND d.status IN ('verified','active')
    AND d.account_id IS DISTINCT FROM app_account_id())
$$;
REVOKE ALL ON FUNCTION shop_domain_taken(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shop_domain_taken(text) TO bodhinox_app, bodhinox_worker;

-- ================================================================ platform console
CREATE FUNCTION crm_platform_shop_domains()
RETURNS TABLE(id uuid, account_id uuid, account_name text, handle text, hostname text, status text, cname_target text,
  provider_txt_name text, provider_txt_value text, created_at timestamptz, verified_at timestamptz, activated_at timestamptz,
  updated_at timestamptz, live_elsewhere boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.id, d.account_id, a.name, s.handle, d.hostname, d.status, d.cname_target, d.provider_txt_name, d.provider_txt_value,
    d.created_at, d.verified_at, d.activated_at, d.updated_at,
    EXISTS (SELECT 1 FROM shop_domains o WHERE o.hostname = d.hostname AND o.id <> d.id AND o.status IN ('verified','active'))
  FROM shop_domains d JOIN accounts a ON a.id = d.account_id LEFT JOIN shop_storefronts s ON s.account_id = d.account_id
  WHERE d.status <> 'pending'
  ORDER BY CASE d.status WHEN 'removing' THEN 0 WHEN 'verified' THEN 1 ELSE 2 END, d.updated_at, d.id
  LIMIT 500
$$;
REVOKE ALL ON FUNCTION crm_platform_shop_domains() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_shop_domains() TO bodhinox_platform;

CREATE FUNCTION crm_platform_shop_domain_set(p_id uuid, p_admin_email text, p_action text, p_reason text, p_cname text,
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
    IF d.status <> 'active' AND NOT (p_action = 'release' AND d.status = 'verified') THEN RAISE EXCEPTION 'shop_domain_state' USING ERRCODE = '22023'; END IF;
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
