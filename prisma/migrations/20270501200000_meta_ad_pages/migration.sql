-- Backlog 62: further Facebook Pages of a login. The first Page of a login stays in meta_ad_connections (page_id, page_token_enc),
-- so code from before reads and writes what it always did; every further one is a row here, with its own token.
-- The app role never reads the token, and only the worker writes. Nothing writes a row while META_ADS_MULTI_LOGIN_ENABLED is unset.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270501200000_meta_ad_pages.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE meta_ad_pages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  page_id text NOT NULL CHECK (page_id ~ '^\d{1,32}$'),
  page_name text CHECK (char_length(page_name) <= 500),
  -- encrypt() output (iv:ct:tag).
  page_token_enc text NOT NULL CHECK (char_length(page_token_enc) BETWEEN 1 AND 8192),
  -- The country of its leads' phone numbers written without a country code; NULL = such a number is not used.
  lead_country_code text CHECK (lead_country_code ~ '^[1-9][0-9]{0,2}$'),
  subscribed_at timestamptz,
  leads_synced_at timestamptz,
  -- Meta code[:subcode] only, never a message body.
  last_error_code text CHECK (last_error_code ~ '^[0-9:]{0,32}$'),
  -- Historical audit identity of the admin who added it.
  added_by uuid,
  added_at timestamptz NOT NULL DEFAULT now(),
  -- A Page belongs to one login of one workspace. Against the first Page of a login the code checks under a lock per Page.
  CONSTRAINT meta_ad_pages_page_key UNIQUE (page_id),
  FOREIGN KEY (account_id, connection_id) REFERENCES meta_ad_connections(account_id, id) ON DELETE CASCADE
);
CREATE INDEX meta_ad_pages_connection ON meta_ad_pages(account_id, connection_id);

ALTER TABLE meta_ad_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_ad_pages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON meta_ad_pages FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON meta_ad_pages FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT (id, account_id, connection_id, page_id, page_name, lead_country_code, subscribed_at, leads_synced_at, last_error_code,
  added_by, added_at) ON meta_ad_pages TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON meta_ad_pages TO bodhinox_worker;

-- FORCE RLS applies to the definer too (same pattern as meta_ads_resolve_owner).
DO $$ BEGIN
  EXECUTE format('CREATE POLICY meta_ad_pages_resolve_owner ON meta_ad_pages FOR SELECT TO %I USING (true)', current_user);
END $$;

-- A login that ends gives up its Pages and their tokens, also when code from before ends it.
CREATE FUNCTION meta_ad_pages_end() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  DELETE FROM meta_ad_pages WHERE account_id = NEW.account_id AND connection_id = NEW.id;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION meta_ad_pages_end() FROM PUBLIC;
CREATE TRIGGER meta_ad_pages_end AFTER UPDATE OF status ON meta_ad_connections -- additive-exception: a small table, and the lock waits at most 5 seconds
  FOR EACH ROW WHEN (NEW.status = 'disconnected') EXECUTE FUNCTION meta_ad_pages_end();

-- Page webhook: Page id -> the login holding it, as its first or a further Page. crm_resolve_page_account stays as it is (first
-- Pages only): code from before would fetch the lead of a further Page with the first Page's token.
CREATE FUNCTION crm_resolve_lead_page(p_page_id text)
RETURNS TABLE(account_id uuid, connection_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT c.account_id, c.id FROM meta_ad_connections c
    WHERE p_page_id ~ '^\d{1,32}$' AND c.page_id = p_page_id AND c.status = 'active'
  UNION ALL
  SELECT c.account_id, c.id FROM meta_ad_pages p JOIN meta_ad_connections c ON c.account_id = p.account_id AND c.id = p.connection_id
    WHERE p_page_id ~ '^\d{1,32}$' AND p.page_id = p_page_id AND c.status = 'active'
  LIMIT 1
$$;
REVOKE ALL ON FUNCTION crm_resolve_lead_page(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_resolve_lead_page(text) TO bodhinox_worker;

-- Connect-time cross-tenant check, now with further Pages.
CREATE OR REPLACE FUNCTION crm_page_owner_account(p_page_id text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT c.account_id FROM meta_ad_connections c
    WHERE p_page_id ~ '^\d{1,32}$' AND c.page_id = p_page_id AND c.status IN ('active','token_invalid')
  UNION ALL
  SELECT p.account_id FROM meta_ad_pages p WHERE p_page_id ~ '^\d{1,32}$' AND p.page_id = p_page_id
  LIMIT 1
$$;
REVOKE ALL ON FUNCTION crm_page_owner_account(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_page_owner_account(text) TO bodhinox_worker;

-- As in 20270415100000, and 'leads' also for a further Page. p_ending is the id of the ending row in any of the four tables.
CREATE OR REPLACE FUNCTION crm_page_subscription_uses(p_page_id text, p_ending uuid DEFAULT NULL) RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT 'leads'::text FROM meta_ad_connections c
    WHERE p_page_id ~ '^\d{1,32}$' AND c.page_id = p_page_id AND c.status IN ('active','token_invalid') AND c.id IS DISTINCT FROM p_ending
  UNION SELECT 'leads' FROM meta_ad_pages p
    WHERE p_page_id ~ '^\d{1,32}$' AND p.page_id = p_page_id AND p.id IS DISTINCT FROM p_ending AND p.connection_id IS DISTINCT FROM p_ending
  UNION SELECT a.connection_kind FROM instagram_accounts a
    WHERE p_page_id ~ '^\d{1,32}$' AND a.facebook_page_id = p_page_id AND a.status <> 'disconnected' AND a.id IS DISTINCT FROM p_ending
  UNION SELECT 'messenger' FROM messenger_pages p
    WHERE p_page_id ~ '^\d{1,32}$' AND p.page_id = p_page_id AND p.status <> 'disconnected' AND p.id IS DISTINCT FROM p_ending
$$;
REVOKE ALL ON FUNCTION crm_page_subscription_uses(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_page_subscription_uses(text, uuid) TO bodhinox_worker;

COMMIT;
