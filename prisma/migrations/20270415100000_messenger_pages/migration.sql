-- v2.3-f: the Facebook Pages a workspace connects for Messenger chats. Same shape and rules as instagram_accounts
-- (20261109100000): the Page token is encrypted by the app (src/lib/whatsapp/encryption.ts) and the app role can never read it;
-- members see the other columns through column grants, and every write runs as the worker inside withTenant. A row stays as
-- 'disconnected' for history: no DELETE for either role. Nothing here calls Meta and nothing writes a row while MESSENGER_ENABLED is off.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270415100000_messenger_pages.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE messenger_pages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  page_id text NOT NULL CHECK (page_id ~ '^\d{1,32}$'),
  page_name text CHECK (char_length(page_name) <= 500),
  -- encrypt() output (iv:ct:tag); NULL once cleared on disconnect.
  page_token_enc text CHECK (char_length(page_token_enc) BETWEEN 1 AND 8192),
  scopes text[] NOT NULL DEFAULT '{}' CHECK (cardinality(scopes) <= 100),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','token_invalid','permission_missing','disconnected')),
  webhook_subscribed_at timestamptz,
  last_webhook_at timestamptz,
  -- Meta code[:subcode] only, never a message body.
  last_error_code text CHECK (last_error_code ~ '^[0-9:]{0,32}$'),
  -- Historical audit identity of the admin who connected it.
  connected_by_user_id uuid,
  connected_at timestamptz NOT NULL DEFAULT now(),
  disconnected_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  -- Reconnecting the same Page reuses its row, so its chats stay with it.
  UNIQUE (account_id, page_id),
  CONSTRAINT messenger_pages_live_token_check CHECK (status = 'disconnected' OR page_token_enc IS NOT NULL)
);
-- One live workspace per Page; disconnect frees it.
CREATE UNIQUE INDEX messenger_pages_live_page ON messenger_pages (page_id) WHERE status <> 'disconnected';

ALTER TABLE messenger_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE messenger_pages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON messenger_pages FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON messenger_pages FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- The app role never reads the token: column grants only, and no writes.
GRANT SELECT (id, account_id, page_id, page_name, scopes, status, webhook_subscribed_at, last_webhook_at, last_error_code,
  connected_by_user_id, connected_at, disconnected_at, created_at, updated_at) ON messenger_pages TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON messenger_pages TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON messenger_pages FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- FORCE RLS applies to the definer too (same pattern as instagram_resolve_owner).
DO $$ BEGIN
  EXECUTE format('CREATE POLICY messenger_resolve_owner ON messenger_pages FOR SELECT TO %I USING (true)', current_user);
END $$;

-- Page webhook: Page id -> the workspace holding it. A Page whose token or permission is broken still resolves, so messages
-- are not lost while staff reconnect.
CREATE FUNCTION crm_resolve_messenger_page(p_page_id text)
RETURNS TABLE(account_id uuid, messenger_page_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT p.account_id, p.id FROM messenger_pages p
  WHERE p_page_id ~ '^\d{1,32}$' AND p.page_id = p_page_id AND p.status <> 'disconnected'
  LIMIT 1
$$;
REVOKE ALL ON FUNCTION crm_resolve_messenger_page(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_resolve_messenger_page(text) TO bodhinox_worker;

-- Connect-time cross-tenant check: which workspace holds this Page for Messenger?
CREATE FUNCTION crm_messenger_page_owner(p_page_id text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT p.account_id FROM messenger_pages p
  WHERE p_page_id ~ '^\d{1,32}$' AND p.page_id = p_page_id AND p.status <> 'disconnected'
  LIMIT 1
$$;
REVOKE ALL ON FUNCTION crm_messenger_page_owner(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_messenger_page_owner(text) TO bodhinox_worker;

-- What live connections of any workspace still need from this Page: 'leads' (lead forms), 'facebook_page' and 'unified'
-- (Instagram, by how it was connected) and 'messenger'. Names only: no workspace, id or token. p_ending is the connection row
-- that is ending, which does not count (its id in any of the three tables).
-- SECURITY DEFINER reads across workspaces through the owner policies meta_ads_resolve_owner, instagram_resolve_owner and
-- messenger_resolve_owner.
CREATE FUNCTION crm_page_subscription_uses(p_page_id text, p_ending uuid DEFAULT NULL) RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT 'leads'::text FROM meta_ad_connections c
    WHERE p_page_id ~ '^\d{1,32}$' AND c.page_id = p_page_id AND c.status IN ('active','token_invalid') AND c.id IS DISTINCT FROM p_ending
  UNION SELECT a.connection_kind FROM instagram_accounts a
    WHERE p_page_id ~ '^\d{1,32}$' AND a.facebook_page_id = p_page_id AND a.status <> 'disconnected' AND a.id IS DISTINCT FROM p_ending
  UNION SELECT 'messenger' FROM messenger_pages p
    WHERE p_page_id ~ '^\d{1,32}$' AND p.page_id = p_page_id AND p.status <> 'disconnected' AND p.id IS DISTINCT FROM p_ending
$$;
REVOKE ALL ON FUNCTION crm_page_subscription_uses(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_page_subscription_uses(text, uuid) TO bodhinox_worker;

COMMIT;
