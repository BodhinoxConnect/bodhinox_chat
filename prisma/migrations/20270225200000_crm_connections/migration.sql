-- v2.1-d: CRM connections (HubSpot first; Zoho, Salesforce and LeadSquared later), off by default.
--
-- crm_connections  one connected CRM account per workspace and provider. credentials_enc is encrypted (encryption.ts) and readable by
--                  the worker role only; the app role changes the two settings columns and nothing else. Connect and disconnect run
--                  through the worker role after the route has checked the admin.
-- crm_record_links which record in the CRM is which contact here (ids only, unless a later batch fills cached_fields).
-- crm_sync_log     what was sent and how it ended: ids and codes only, never a name, number, email or message. 90 days
--                  (data.retention_sweep), except rows whose outcome is not known.
-- The display_fields, log_*, chat_link_field, provider_options, cached_fields and through_at columns are for v2.1-e to v2.1-k, which are
-- planned without migrations. Nothing reads them yet.
-- New, empty tables, so plain checks and indexes are fine. The foreign keys to contacts are in 20270225200010.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270225200000_crm_connections.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE crm_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('hubspot', 'zoho', 'salesforce', 'leadsquared')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'token_invalid')),
  credentials_enc text NOT NULL CHECK (char_length(credentials_enc) BETWEEN 1 AND 16384),
  token_expires_at timestamptz,
  external_account_id text NOT NULL CHECK (char_length(external_account_id) BETWEEN 1 AND 200),
  external_label text NOT NULL CHECK (char_length(external_label) BETWEEN 1 AND 200),
  api_base text CHECK (api_base ~ '^https://' AND char_length(api_base) <= 300),
  scopes text[] NOT NULL DEFAULT '{}' CHECK (cardinality(scopes) <= 100),
  push_new_contacts boolean NOT NULL DEFAULT true,
  field_map jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(field_map) = 'array' AND octet_length(field_map::text) <= 8192),
  display_fields jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(display_fields) = 'array' AND octet_length(display_fields::text) <= 4096),
  log_chats boolean NOT NULL DEFAULT false,
  log_ai_summaries boolean NOT NULL DEFAULT false,
  log_calls boolean NOT NULL DEFAULT false,
  call_recording_links boolean NOT NULL DEFAULT false,
  chat_link_field text CHECK (char_length(chat_link_field) <= 200),
  provider_options jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(provider_options) = 'object' AND octet_length(provider_options::text) <= 8192),
  last_error_code text CHECK (last_error_code ~ '^[a-z_]{1,40}$'),
  last_synced_at timestamptz,
  connected_by uuid,
  connected_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, provider),
  UNIQUE (account_id, id)
);

ALTER TABLE crm_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_connections FORCE ROW LEVEL SECURITY;
REVOKE ALL ON crm_connections FROM PUBLIC;
CREATE POLICY tenant_read ON crm_connections FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY admin_update ON crm_connections FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_all ON crm_connections FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- crm_platform_usage_value counts these rows; forced row security binds its owner too.
DO $$ BEGIN EXECUTE format('CREATE POLICY crm_migration_owner ON crm_connections FOR SELECT TO %I USING (true)', current_user); END $$;
-- Every column except credentials_enc, token_expires_at and api_base.
GRANT SELECT (id, account_id, provider, status, external_account_id, external_label, scopes, push_new_contacts, field_map,
  display_fields, log_chats, log_ai_summaries, log_calls, call_recording_links, chat_link_field, provider_options,
  last_error_code, last_synced_at, connected_by, connected_at, created_at, updated_at) ON crm_connections TO bodhinox_app;
GRANT UPDATE (push_new_contacts, field_map) ON crm_connections TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON crm_connections TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON crm_connections FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE crm_record_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  external_object text NOT NULL CHECK (external_object ~ '^[a-z_]{1,40}$'),
  external_id text NOT NULL CHECK (external_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  -- found: the record was already in the CRM (it is never changed). created: we made it.
  origin text NOT NULL CHECK (origin IN ('found', 'created')),
  cached_fields jsonb CHECK (octet_length(cached_fields::text) <= 16384),
  fields_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (connection_id, contact_id),
  FOREIGN KEY (account_id, connection_id) REFERENCES crm_connections(account_id, id) ON DELETE CASCADE
);
CREATE INDEX crm_record_links_contact_idx ON crm_record_links (account_id, contact_id);

ALTER TABLE crm_record_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_record_links FORCE ROW LEVEL SECURITY;
REVOKE ALL ON crm_record_links FROM PUBLIC;
CREATE POLICY tenant_read ON crm_record_links FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_all ON crm_record_links FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON crm_record_links TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON crm_record_links TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON crm_record_links FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- crm_merge_contacts moves every foreign key to contacts with one plain UPDATE. When both contacts are linked on the same connection
-- that would break the unique key, so the kept contact's link stays and the other row is left to go with the merged contact (cascade).
CREATE FUNCTION crm_record_links_keep_one() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.contact_id IS DISTINCT FROM OLD.contact_id AND EXISTS (SELECT 1 FROM crm_record_links l
      WHERE l.connection_id = NEW.connection_id AND l.contact_id = NEW.contact_id AND l.id <> OLD.id) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION crm_record_links_keep_one() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_record_links_keep_one() TO bodhinox_app, bodhinox_worker;
CREATE TRIGGER keep_one_link BEFORE UPDATE OF contact_id ON crm_record_links FOR EACH ROW EXECUTE FUNCTION crm_record_links_keep_one();

CREATE TABLE crm_sync_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('contact_push', 'record_refresh', 'chat_log', 'ai_summary', 'call_log', 'chat_link')),
  dedupe_key text NOT NULL CHECK (char_length(dedupe_key) BETWEEN 3 AND 200),
  subject_id uuid NOT NULL,
  contact_id uuid,
  status text NOT NULL DEFAULT 'working' CHECK (status IN ('working', 'done', 'skipped', 'failed', 'unknown')),
  code text CHECK (code ~ '^[a-z_]{1,40}$'),
  external_id text CHECK (external_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  through_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  UNIQUE (account_id, id),
  UNIQUE (connection_id, dedupe_key),
  FOREIGN KEY (account_id, connection_id) REFERENCES crm_connections(account_id, id) ON DELETE CASCADE
);
CREATE INDEX crm_sync_log_connection_idx ON crm_sync_log (account_id, connection_id, created_at DESC);
CREATE INDEX crm_sync_log_contact_idx ON crm_sync_log (account_id, contact_id) WHERE contact_id IS NOT NULL;

ALTER TABLE crm_sync_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_sync_log FORCE ROW LEVEL SECURITY;
REVOKE ALL ON crm_sync_log FROM PUBLIC;
CREATE POLICY admin_read ON crm_sync_log FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
-- "It was sent" in Needs review settles the row with the admin's own rights.
CREATE POLICY admin_update ON crm_sync_log FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_all ON crm_sync_log FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON crm_sync_log TO bodhinox_app;
GRANT UPDATE (status, code, settled_at) ON crm_sync_log TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON crm_sync_log TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON crm_sync_log FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
