-- Backlog 87: a workspace's own address for its tracked links (links.brand.com), beside the one of its shop. Inert while
-- LINK_CUSTOM_DOMAIN_ENABLED is off.
--
-- It is a second kind of row in shop_domains, so proof, the daily check, the staff steps and the row policies are the same. Every
-- existing row is a shop's. One live row per workspace and kind; shop_domains_hostname_proven_key stays as it is, so a proven host
-- name still belongs to one workspace and to one kind.
-- shop_domains is tiny (the feature was never on). If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270502100000_link_domains.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shop_domains ADD COLUMN purpose text NOT NULL DEFAULT 'shop';
ALTER TABLE shop_domains ADD CONSTRAINT shop_domains_purpose_check CHECK (purpose IN ('shop','links')) NOT VALID;
CREATE UNIQUE INDEX shop_domains_account_purpose_live_key ON shop_domains(account_id, purpose) WHERE status <> 'removing'; -- additive-exception: a handful of rows, built in no time
DROP INDEX shop_domains_account_live_key; -- additive-exception: replaced by the wider one above
-- Set once, with the claim: no role may change it.
GRANT INSERT (purpose) ON shop_domains TO bodhinox_app;

-- A shop opens only at a shop's address.
CREATE OR REPLACE FUNCTION resolve_shop_domain(p_hostname text) RETURNS TABLE(account_id uuid, handle text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.account_id, s.handle FROM shop_domains d JOIN shop_storefronts s ON s.account_id = d.account_id AND s.published
  WHERE d.hostname = p_hostname AND d.status = 'active' AND d.purpose = 'shop'
$$;
REVOKE ALL ON FUNCTION resolve_shop_domain(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_shop_domain(text) TO bodhinox_worker;
CREATE OR REPLACE FUNCTION resolve_shop_handle_domain(p_handle text) RETURNS TABLE(hostname text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.hostname FROM shop_storefronts s JOIN shop_domains d ON d.account_id = s.account_id AND d.status = 'active' AND d.purpose = 'shop'
  WHERE s.handle = p_handle AND s.published
$$;
REVOKE ALL ON FUNCTION resolve_shop_handle_domain(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_shop_handle_domain(text) TO bodhinox_worker;

-- The workspace whose tracked links an active address opens.
CREATE FUNCTION resolve_link_domain(p_hostname text) RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.account_id FROM shop_domains d WHERE d.hostname = p_hostname AND d.status = 'active' AND d.purpose = 'links'
$$;
REVOKE ALL ON FUNCTION resolve_link_domain(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_link_domain(text) TO bodhinox_worker;

-- The console list also says which kind an address is.
DROP FUNCTION crm_platform_shop_domains(); -- additive-exception: recreated below with one more column; read by name, console only
CREATE FUNCTION crm_platform_shop_domains()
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
REVOKE ALL ON FUNCTION crm_platform_shop_domains() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_shop_domains() TO bodhinox_platform;

COMMIT;
