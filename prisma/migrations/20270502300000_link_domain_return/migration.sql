-- Backlog 87, repairs. Inert while LINK_CUSTOM_DOMAIN_ENABLED is off and for the addresses of shops.
--
-- 1. Going back to a release that does not know shop_domains.purpose: it must never take the address of the tracked links for the
--    shop's. So app and worker see and change a 'links' row only in a transaction that says it knows them (app.link_domains = 'on',
--    src/lib/commerce/link-domain.ts), and the old console list holds shop addresses only; the new one is crm_platform_own_domains.
--    This is no border between workspaces: that one is still account_id in the policies before. shop_domain_taken keeps counting
--    links addresses, so an old release cannot give a proven one away.
-- 2. A links address that was active and stopped is active again at the first check that finds its records: sent links and printed
--    codes carry it. activated_at stays on such a row to say that staff connected it. Not when the same name was proven or given back
--    elsewhere meanwhile: staff may have deleted it at the hosting side, so it waits for them. So does a shop's address, as before.
-- No row is rewritten; shop_domains is tiny (the feature was never on). If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270502300000_link_domain_return.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE POLICY links_known ON shop_domains AS RESTRICTIVE FOR ALL TO bodhinox_app, bodhinox_worker -- additive-exception: catalogue change only, on a tiny table
  USING (purpose = 'shop' OR current_setting('app.link_domains', true) = 'on')
  WITH CHECK (purpose = 'shop' OR current_setting('app.link_domains', true) = 'on');

-- The list an older release reads: as before, without the addresses of tracked links.
CREATE OR REPLACE FUNCTION crm_platform_shop_domains()
RETURNS TABLE(id uuid, account_id uuid, account_name text, handle text, hostname text, status text, cname_target text,
  provider_txt_name text, provider_txt_value text, created_at timestamptz, verified_at timestamptz, activated_at timestamptz,
  updated_at timestamptz, live_elsewhere boolean, check_error text, last_checked_at timestamptz, purpose text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.id, d.account_id, a.name, s.handle, d.hostname, d.status, d.cname_target, d.provider_txt_name, d.provider_txt_value,
    d.created_at, d.verified_at, d.activated_at, d.updated_at,
    EXISTS (SELECT 1 FROM shop_domains o WHERE o.hostname = d.hostname AND o.id <> d.id AND o.status IN ('verified','active')),
    d.check_error, d.last_checked_at, d.purpose
  FROM shop_domains d JOIN accounts a ON a.id = d.account_id LEFT JOIN shop_storefronts s ON s.account_id = d.account_id
  WHERE d.status <> 'pending' AND d.purpose = 'shop'
  ORDER BY CASE d.status WHEN 'removing' THEN 0 WHEN 'stopped' THEN 1 WHEN 'verified' THEN 2 ELSE 3 END, d.verified_at, d.id
  LIMIT 500
$$;
REVOKE ALL ON FUNCTION crm_platform_shop_domains() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_shop_domains() TO bodhinox_platform;

-- The console list of both kinds.
CREATE FUNCTION crm_platform_own_domains()
RETURNS TABLE(id uuid, account_id uuid, account_name text, handle text, hostname text, status text, cname_target text,
  provider_txt_name text, provider_txt_value text, created_at timestamptz, verified_at timestamptz, activated_at timestamptz,
  updated_at timestamptz, live_elsewhere boolean, check_error text, last_checked_at timestamptz, purpose text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.id, d.account_id, a.name, s.handle, d.hostname, d.status, d.cname_target, d.provider_txt_name, d.provider_txt_value,
    d.created_at, d.verified_at, d.activated_at, d.updated_at,
    EXISTS (SELECT 1 FROM shop_domains o WHERE o.hostname = d.hostname AND o.id <> d.id AND o.status IN ('verified','active')),
    d.check_error, d.last_checked_at, d.purpose
  FROM shop_domains d JOIN accounts a ON a.id = d.account_id LEFT JOIN shop_storefronts s ON s.account_id = d.account_id
  WHERE d.status <> 'pending'
  ORDER BY CASE d.status WHEN 'removing' THEN 0 WHEN 'stopped' THEN 1 WHEN 'verified' THEN 2 ELSE 3 END, d.verified_at, d.id
  LIMIT 500
$$;
REVOKE ALL ON FUNCTION crm_platform_own_domains() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_own_domains() TO bodhinox_platform;

-- As before, except for a stopped links address: see 2 above. The caller also looked where the address leads.
CREATE OR REPLACE FUNCTION shop_domain_recheck(p_id uuid, p_token text, p_result text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE d shop_domains%ROWTYPE; after_status text; connected_at timestamptz;
BEGIN
  IF p_result IS NULL OR p_result NOT IN ('found','not_found','mismatch') THEN RAISE EXCEPTION 'invalid_recheck_result' USING ERRCODE = '22023'; END IF;
  SELECT * INTO d FROM shop_domains WHERE id = p_id AND account_id = app_account_id() AND token = p_token
    AND status IN ('verified','active','stopped') FOR UPDATE;
  IF NOT FOUND THEN RETURN 'gone'; END IF;
  -- Since when a links address is connected at the hosting side, also while it is stopped.
  IF d.purpose = 'links' AND NOT EXISTS (SELECT 1 FROM shop_domains o WHERE o.hostname = d.hostname AND o.id <> d.id AND o.status <> 'pending') THEN
    connected_at := d.activated_at;
  END IF;

  IF p_result = 'found' AND d.status <> 'stopped' THEN
    UPDATE shop_domains SET missed_at = NULL, check_error = NULL, last_checked_at = now() WHERE id = d.id;
    RETURN 'kept';
  ELSIF p_result = 'found' THEN
    after_status := CASE WHEN connected_at IS NULL THEN 'verified' ELSE 'active' END;
    BEGIN
      UPDATE shop_domains SET status = after_status, activated_at = connected_at, verified_at = now(), missed_at = NULL, check_error = NULL, last_checked_at = now() WHERE id = d.id;
    EXCEPTION WHEN unique_violation THEN
      UPDATE shop_domains SET check_error = 'taken', activated_at = NULL, last_checked_at = now() WHERE id = d.id;
      RETURN 'taken';
    END;
  ELSIF d.status = 'stopped' THEN
    UPDATE shop_domains SET check_error = p_result, activated_at = connected_at, last_checked_at = now() WHERE id = d.id;
    RETURN 'stopped';
  ELSIF d.missed_at IS NULL OR d.missed_at > now() - interval '5 hours' THEN
    UPDATE shop_domains SET missed_at = COALESCE(missed_at, now()), check_error = p_result, last_checked_at = now() WHERE id = d.id;
    RETURN 'missed';
  ELSE
    UPDATE shop_domains SET status = 'stopped', activated_at = connected_at, check_error = p_result, last_checked_at = now() WHERE id = d.id;
    after_status := 'stopped';
  END IF;

  INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES (d.account_id, NULL, 'shop_domain.' || CASE after_status WHEN 'stopped' THEN 'stopped' ELSE 'proven_again' END, d.id::text,
      jsonb_build_object('hostname', d.hostname, 'from', d.status, 'to', after_status, 'txt_record', p_result));
  RETURN after_status;
END $$;
REVOKE ALL ON FUNCTION shop_domain_recheck(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shop_domain_recheck(uuid, text, text) TO bodhinox_worker;

-- As before, and every stopped links address too.
CREATE OR REPLACE FUNCTION crm_shop_domains_to_recheck() RETURNS TABLE(account_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.account_id, d.id FROM shop_domains d WHERE d.status IN ('verified','active') OR (d.status = 'stopped' AND d.purpose = 'links')
$$;
REVOKE ALL ON FUNCTION crm_shop_domains_to_recheck() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_shop_domains_to_recheck() TO bodhinox_worker;

COMMIT;
