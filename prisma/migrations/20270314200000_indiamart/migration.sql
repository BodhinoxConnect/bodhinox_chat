-- ie-g: IndiaMART leads. Nothing reads these tables unless INDIAMART_ENABLED is "true".
--
-- indiamart_connections  one IndiaMART account per workspace: its Pull API key (encrypted by encryption.ts), when to ask again, and the
--                        auto-reply rule with the admin's recorded consent confirmation (a check refuses a live rule without it).
--                        credentials_enc and key_fingerprint are readable by the worker role only; the app role reads the rest and writes
--                        nothing: connect, rule and disconnect run on the worker client after the route has checked the admin. One key
--                        belongs to one workspace, because IndiaMART answers a key once every 5 minutes.
-- indiamart_leads        one row per enquiry, for ever. connection_id has no key to the connection on purpose: the rows stay after a
--                        disconnect, so a reconnect never imports or messages an enquiry twice. Erasure empties a row and keeps its id.
-- New, empty tables. The key to contacts is in 20270314200100 (one table lock per file).
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270314200000_indiamart, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE indiamart_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'key_invalid')),
  credentials_enc text NOT NULL CHECK (char_length(credentials_enc) BETWEEN 1 AND 4096),
  key_fingerprint text NOT NULL CHECK (key_fingerprint ~ '^[0-9a-f]{64}$'),
  key_last4 text NOT NULL CHECK (char_length(key_last4) = 4),
  -- Enquiries up to here are stored; moves only after a good answer was stored whole.
  pulled_until timestamptz,
  next_pull_at timestamptz NOT NULL DEFAULT now(),
  last_pull_at timestamptz,
  last_lead_at timestamptz,
  failure_count int NOT NULL DEFAULT 0 CHECK (failure_count BETWEEN 0 AND 1000),
  last_error_code text CHECK (last_error_code ~ '^[a-z_]{1,40}$'),
  followup_enabled boolean NOT NULL DEFAULT false,
  template_name text CHECK (template_name ~ '^[a-z0-9_]+$' AND char_length(template_name) <= 512),
  template_language text CHECK (char_length(template_language) <= 15),
  -- No foreign key: the number is checked when the rule is saved and again when a message is sent.
  whatsapp_config_id uuid,
  variable_map jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(variable_map) <= 4096),
  consent_confirmed_at timestamptz,
  consent_confirmed_by uuid,
  followup_enabled_at timestamptz,
  connected_by uuid,
  connected_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id),
  UNIQUE (account_id, id),
  UNIQUE (key_fingerprint),
  CONSTRAINT indiamart_connections_consent_check CHECK (NOT followup_enabled
    OR (consent_confirmed_at IS NOT NULL AND followup_enabled_at IS NOT NULL AND template_name IS NOT NULL))
);
ALTER TABLE indiamart_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE indiamart_connections FORCE ROW LEVEL SECURITY;
REVOKE ALL ON indiamart_connections FROM PUBLIC;
CREATE POLICY tenant_read ON indiamart_connections FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_all ON indiamart_connections FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- FORCE RLS applies to the owner of indiamart_connections_due() too.
CREATE POLICY indiamart_migration_owner ON indiamart_connections FOR SELECT TO CURRENT_USER USING (true);
-- Every column except credentials_enc and key_fingerprint; no writes.
GRANT SELECT (id, account_id, status, key_last4, pulled_until, next_pull_at, last_pull_at, last_lead_at, failure_count, last_error_code,
  followup_enabled, template_name, template_language, whatsapp_config_id, variable_map, consent_confirmed_at, consent_confirmed_by,
  followup_enabled_at, connected_by, connected_at, created_at, updated_at) ON indiamart_connections TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON indiamart_connections TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON indiamart_connections FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE indiamart_leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  unique_query_id text NOT NULL CHECK (unique_query_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  query_type text CHECK (query_type ~ '^[A-Z]{1,8}$'),
  query_time timestamptz,
  status text NOT NULL DEFAULT 'stored' CHECK (status IN ('stored', 'erased')),
  sender_name text CHECK (char_length(sender_name) <= 200),
  sender_phone text CHECK (sender_phone ~ '^\d{7,15}$'),
  sender_email text CHECK (char_length(sender_email) <= 320),
  sender_company text CHECK (char_length(sender_company) <= 200),
  sender_city text CHECK (char_length(sender_city) <= 100),
  sender_state text CHECK (char_length(sender_state) <= 100),
  country_iso text CHECK (country_iso ~ '^[A-Z]{2}$'),
  subject text CHECK (char_length(subject) <= 500),
  product_name text CHECK (char_length(product_name) <= 500),
  message text CHECK (char_length(message) <= 4000),
  contact_id uuid,
  -- NULL: no auto-reply was due (no live rule, or the enquiry is older than the rule).
  followup_status text CHECK (followup_status IN ('queued', 'sent', 'skipped', 'failed', 'unclear')),
  followup_reason text CHECK (followup_reason ~ '^[a-z_]{1,40}$'),
  followup_template text CHECK (char_length(followup_template) <= 512),
  followup_settled_at timestamptz,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, unique_query_id),
  UNIQUE (account_id, id)
);
CREATE INDEX indiamart_leads_list ON indiamart_leads (account_id, received_at DESC);
CREATE INDEX indiamart_leads_contact ON indiamart_leads (account_id, contact_id);
ALTER TABLE indiamart_leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE indiamart_leads FORCE ROW LEVEL SECURITY;
REVOKE ALL ON indiamart_leads FROM PUBLIC;
-- Members see the buyer as a normal contact; the raw enquiry is for admins.
CREATE POLICY admin_read ON indiamart_leads FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_all ON indiamart_leads FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON indiamart_leads TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON indiamart_leads TO bodhinox_worker;

-- Scheduler: the workspaces whose next pull is due.
CREATE FUNCTION indiamart_connections_due() RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT c.account_id FROM indiamart_connections c
  WHERE c.status = 'active' AND c.next_pull_at <= now()
  ORDER BY c.next_pull_at LIMIT 2000
$$;
REVOKE ALL ON FUNCTION indiamart_connections_due() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION indiamart_connections_due() TO bodhinox_worker;
COMMIT;
