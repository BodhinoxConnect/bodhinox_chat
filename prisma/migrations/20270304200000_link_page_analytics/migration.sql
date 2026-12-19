-- v2.4-e2: the link page's Instagram post grid, its click day counts and an optional web form block, all behind
-- LINK_PAGE_V2_ENABLED (default off). Additive: three new tables and one SECURITY DEFINER lookup; no existing table,
-- column or check constraint is changed.
-- shop_link_page_grid_settings: per workspace, whether the grid is on, which Instagram account feeds it, which of the
--   workspace's web forms (v2.4-f) the page shows, and when the worker last refreshed the grid. Admins write the choices;
--   the worker writes only refreshed_at and error_code.
-- shop_link_page_grid: up to 12 cached posts (an image address and the post link, never a caption). The worker writes the
--   rows; admins may change only target_key (a saved link or a published product the tile opens).
-- shop_link_page_clicks: one counter per workspace, UTC day and target key. No address, user agent, referrer or query is
--   stored. Only the worker writes (the public redirect runs as the worker role under withTenant).
-- Every table: account_id from app.account_id, cascade with the account, forced row-level security.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270304200000_link_page_analytics.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE shop_link_page_grid_settings (
  account_id uuid PRIMARY KEY DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  instagram_account_id uuid,
  web_form_id uuid,
  refreshed_at timestamptz,
  error_code text CHECK (error_code IS NULL OR error_code IN ('instagram_disconnected','instagram_token_invalid')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shop_link_page_grid_settings_instagram_fkey FOREIGN KEY (account_id, instagram_account_id)
    REFERENCES instagram_accounts(account_id, id) ON DELETE SET NULL (instagram_account_id),
  CONSTRAINT shop_link_page_grid_settings_web_form_fkey FOREIGN KEY (account_id, web_form_id)
    REFERENCES web_forms(account_id, id) ON DELETE SET NULL (web_form_id)
);

ALTER TABLE shop_link_page_grid_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_link_page_grid_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON shop_link_page_grid_settings FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY tenant_write ON shop_link_page_grid_settings FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_update ON shop_link_page_grid_settings FOR UPDATE TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- FORCE RLS applies to the definer's owner too (pattern 20261108101000_fulfilment_wiring).
CREATE POLICY link_page_grid_migration_owner ON shop_link_page_grid_settings FOR SELECT TO current_user USING (true);
GRANT SELECT, INSERT ON shop_link_page_grid_settings TO bodhinox_app;
GRANT UPDATE (enabled, instagram_account_id, web_form_id, updated_at) ON shop_link_page_grid_settings TO bodhinox_app;
GRANT SELECT ON shop_link_page_grid_settings TO bodhinox_worker;
GRANT UPDATE (refreshed_at, error_code, updated_at) ON shop_link_page_grid_settings TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON shop_link_page_grid_settings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
-- Another Instagram account (or none) makes the grid unrefreshed, so the public page hides the previous account's posts
-- until the worker has fetched the new one's; admins still cannot set refreshed_at themselves.
CREATE FUNCTION shop_link_page_grid_account_changed() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.instagram_account_id IS DISTINCT FROM OLD.instagram_account_id THEN
    NEW.refreshed_at := NULL;
    NEW.error_code := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER grid_account_changed BEFORE UPDATE ON shop_link_page_grid_settings
  FOR EACH ROW EXECUTE FUNCTION shop_link_page_grid_account_changed();

CREATE TABLE shop_link_page_grid (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  media_id text NOT NULL CHECK (media_id ~ '^[0-9]{1,32}$'),
  position smallint NOT NULL CHECK (position BETWEEN 0 AND 11),
  preview_url text NOT NULL CHECK (preview_url ~ '^https://' AND char_length(preview_url) <= 2048),
  permalink text NOT NULL CHECK (permalink ~ '^https://(www\.)?instagram\.com/' AND char_length(permalink) <= 2048),
  taken_at timestamptz,
  target_key text CHECK (target_key IS NULL OR target_key ~ '^(l-[0-9a-f]{16}|p-[0-9a-f-]{36})$'),
  PRIMARY KEY (account_id, media_id)
);

ALTER TABLE shop_link_page_grid ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_link_page_grid FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON shop_link_page_grid FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY admin_update ON shop_link_page_grid FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_write ON shop_link_page_grid FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON shop_link_page_grid TO bodhinox_app;
GRANT UPDATE (target_key) ON shop_link_page_grid TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON shop_link_page_grid TO bodhinox_worker;

CREATE TABLE shop_link_page_clicks (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  day date NOT NULL,
  target_key text NOT NULL CHECK (target_key ~ '^(l-[0-9a-f]{16}|p-[0-9a-f-]{36}|t-[0-9]{1,32}|shop)$'),
  clicks integer NOT NULL CHECK (clicks >= 0),
  PRIMARY KEY (account_id, day, target_key)
);

ALTER TABLE shop_link_page_clicks ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_link_page_clicks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON shop_link_page_clicks FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY worker_write ON shop_link_page_clicks FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON shop_link_page_clicks TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON shop_link_page_clicks TO bodhinox_worker;

-- Workspaces whose grid the 6-hourly sweep refreshes (worker only).
CREATE FUNCTION crm_accounts_for_link_page_grid() RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT account_id FROM shop_link_page_grid_settings WHERE enabled AND instagram_account_id IS NOT NULL
$$;
REVOKE ALL ON FUNCTION crm_accounts_for_link_page_grid() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_accounts_for_link_page_grid() TO bodhinox_worker;

COMMIT;
