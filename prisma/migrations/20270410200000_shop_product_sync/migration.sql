-- Backlog 333: products stay in sync. Nothing reads or writes these tables unless PRODUCT_SYNC_ENABLED is "true", except that a
-- disconnected store turns its sync off whatever the switch says.
--
-- shop_product_sync     one row per connected store: on, paused or off, what it may change, how far it has read, and for WooCommerce the
--                       read-only key (encrypted) with who agreed that we keep it. The app role writes the key and never reads it. A
--                       check refuses a key without that agreement, and a key while the sync is off.
-- shop_variant_sources  which variant of the store is which variant here. variant_id is empty for an option the store has and this shop
--                       does not. Backlog 340 reads the Shopify variant id here. gone_at: the store no longer sells it (deleted, archived
--                       or a draft there).
--
-- product_syncs_due() lists, across workspaces, the syncs whose next run is due. It returns ids only.
-- The keys to shopify_stores, woocommerce_stores and shop_variants are in the next three files (one table in use per transaction).
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270410200000_shop_product_sync, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE shop_product_sync (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  shopify_store_id uuid,
  woo_store_id uuid,
  status text NOT NULL DEFAULT 'on' CHECK (status IN ('on', 'paused', 'off')),
  -- 'prices': prices and stock only. 'everything': also names, texts and photos.
  mode text NOT NULL DEFAULT 'prices' CHECK (mode IN ('prices', 'everything')),
  sync_stock boolean NOT NULL DEFAULT false,
  credentials_enc text CHECK (char_length(credentials_enc) <= 2000),
  has_key boolean GENERATED ALWAYS AS (credentials_enc IS NOT NULL) STORED,
  key_agreed_at timestamptz,
  key_agreed_by uuid,
  -- Runs work with this person's rights and stop when they lose them.
  turned_on_by uuid NOT NULL,
  -- The last change of the settings above. A run that started before it does not count as having read everything.
  settings_at timestamptz NOT NULL DEFAULT now(),
  next_run_at timestamptz NOT NULL DEFAULT now(),
  -- Changes up to here are read; empty: the next run reads everything.
  changes_read_until timestamptz,
  last_full_at timestamptz,
  failure_count integer NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  pause_code text CHECK (pause_code ~ '^[a-z][a-z0-9_]{1,63}$'),
  paused_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, shopify_store_id),
  UNIQUE (account_id, woo_store_id),
  CONSTRAINT shop_product_sync_one_store_check CHECK ((shopify_store_id IS NULL) <> (woo_store_id IS NULL)),
  CONSTRAINT shop_product_sync_key_check CHECK (credentials_enc IS NULL
    OR (woo_store_id IS NOT NULL AND status <> 'off' AND key_agreed_at IS NOT NULL AND key_agreed_by IS NOT NULL)),
  CONSTRAINT shop_product_sync_woo_key_check CHECK (woo_store_id IS NULL OR status <> 'on' OR credentials_enc IS NOT NULL)
);
CREATE INDEX shop_product_sync_due_idx ON shop_product_sync (next_run_at) WHERE status = 'on';

ALTER TABLE shop_product_sync ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_product_sync FORCE ROW LEVEL SECURITY;
REVOKE ALL ON shop_product_sync FROM PUBLIC;
CREATE POLICY admin_read ON shop_product_sync FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_insert ON shop_product_sync FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND turned_on_by = app_user_id());
CREATE POLICY admin_update ON shop_product_sync FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_all ON shop_product_sync FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- FORCE RLS applies to the owner of product_syncs_due() too.
CREATE POLICY product_sync_migration_owner ON shop_product_sync FOR SELECT TO CURRENT_USER USING (true);
-- Every column except credentials_enc.
GRANT SELECT (id, account_id, shopify_store_id, woo_store_id, status, mode, sync_stock, has_key, key_agreed_at, key_agreed_by, turned_on_by,
  settings_at, next_run_at, changes_read_until, last_full_at, failure_count, pause_code, paused_at, created_at, updated_at)
  ON shop_product_sync TO bodhinox_app;
GRANT INSERT (account_id, shopify_store_id, woo_store_id, status, mode, sync_stock, credentials_enc, key_agreed_at, key_agreed_by, turned_on_by)
  ON shop_product_sync TO bodhinox_app;
GRANT UPDATE (status, mode, sync_stock, credentials_enc, key_agreed_at, key_agreed_by, turned_on_by, settings_at, next_run_at,
  changes_read_until, failure_count, pause_code, paused_at) ON shop_product_sync TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON shop_product_sync TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON shop_product_sync FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE shop_variant_sources (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  sync_id uuid NOT NULL,
  -- The store's own ids, digits only (for Shopify the number at the end of the gid). A simple WooCommerce product is its own variant.
  source_product_id text NOT NULL CHECK (source_product_id ~ '^[0-9]{1,20}$'),
  source_variant_id text NOT NULL CHECK (source_variant_id ~ '^[0-9]{1,20}$'),
  variant_id uuid,
  -- What was last written here, as a digest. Empty: write it again on the next read.
  content_hash text CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  gone_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sync_id, source_variant_id),
  FOREIGN KEY (account_id, sync_id) REFERENCES shop_product_sync (account_id, id) ON DELETE CASCADE
);
CREATE INDEX shop_variant_sources_product_idx ON shop_variant_sources (sync_id, source_product_id);
CREATE INDEX shop_variant_sources_variant_idx ON shop_variant_sources (account_id, variant_id);
-- One variant here follows at most one live variant of a store.
CREATE UNIQUE INDEX shop_variant_sources_live_key ON shop_variant_sources (sync_id, variant_id) WHERE gone_at IS NULL AND variant_id IS NOT NULL;

ALTER TABLE shop_variant_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_variant_sources FORCE ROW LEVEL SECURITY;
REVOKE ALL ON shop_variant_sources FROM PUBLIC;
CREATE POLICY tenant_read ON shop_variant_sources FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
-- Written with the products, in the same transaction, on the app role as the admin who turned the sync on.
CREATE POLICY admin_insert ON shop_variant_sources FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_update ON shop_variant_sources FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT ON shop_variant_sources TO bodhinox_app;
GRANT UPDATE (source_product_id, variant_id, content_hash, last_seen_at, gone_at) ON shop_variant_sources TO bodhinox_app;
GRANT SELECT ON shop_variant_sources TO bodhinox_worker;

CREATE FUNCTION product_syncs_due() RETURNS TABLE(account_id uuid, sync_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT y.account_id, y.id FROM shop_product_sync y
  LEFT JOIN shopify_stores s ON s.account_id = y.account_id AND s.id = y.shopify_store_id
  WHERE y.status = 'on' AND y.next_run_at <= now()
    AND (y.woo_store_id IS NOT NULL OR (s.uninstalled_at IS NULL AND s.reconnect_required_at IS NULL AND s.access_token_enc IS NOT NULL))
  ORDER BY y.next_run_at, y.id LIMIT 200
$$;
REVOKE ALL ON FUNCTION product_syncs_due() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION product_syncs_due() TO bodhinox_worker;
COMMIT;
