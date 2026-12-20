-- v2.4-g: send collected leads to Mailchimp, off by default (EMAIL_TOOLS_ENABLED).
--
-- email_tool_connections  one connected Mailchimp account per workspace. credentials_enc (the API key, encrypted by encryption.ts) and dc
--                         (its data centre) are readable by the worker role only; the app role reads the rest and writes nothing. Connect,
--                         list choice and disconnect run on the worker client after the route has checked the admin.
-- email_tool_pushes       one row per lead sent (or not sent) and how it ended: ids and codes only, never an email, a name or an answer.
--                         90 days (data.retention_sweep), except rows still working.
-- web_forms               the two fields of a form whose answers are sent: an 'email' field and an 'opt_in' consent field.
-- New, empty tables, so plain checks and indexes are fine. The web_forms check is NOT VALID here and validated in 20270305300100.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270305300000_email_tools.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE email_tool_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('mailchimp')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'key_invalid')),
  credentials_enc text NOT NULL CHECK (char_length(credentials_enc) BETWEEN 1 AND 4096),
  -- Mailchimp data centres are usN; the API host is built from this and nothing else.
  dc text NOT NULL CHECK (dc ~ '^us[0-9]{1,3}$'),
  external_account_id text NOT NULL CHECK (external_account_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  external_label text NOT NULL CHECK (char_length(external_label) BETWEEN 1 AND 200),
  list_id text CHECK (list_id ~ '^[A-Za-z0-9]{1,32}$'),
  list_name text CHECK (char_length(list_name) <= 200),
  list_has_fname boolean NOT NULL DEFAULT false,
  last_error_code text CHECK (last_error_code ~ '^[a-z_]{1,40}$'),
  last_pushed_at timestamptz,
  connected_by uuid,
  connected_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, provider),
  UNIQUE (account_id, id)
);
ALTER TABLE email_tool_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_tool_connections FORCE ROW LEVEL SECURITY;
REVOKE ALL ON email_tool_connections FROM PUBLIC;
CREATE POLICY tenant_read ON email_tool_connections FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_all ON email_tool_connections FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- Every column except credentials_enc and dc; no writes.
GRANT SELECT (id, account_id, provider, status, external_account_id, external_label, list_id, list_name, list_has_fname,
  last_error_code, last_pushed_at, connected_by, connected_at, created_at, updated_at) ON email_tool_connections TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON email_tool_connections TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON email_tool_connections FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE email_tool_pushes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('web_form', 'flow')),
  -- The finished web form draft, or the flow run.
  subject_id uuid NOT NULL,
  dedupe_key text NOT NULL CHECK (char_length(dedupe_key) BETWEEN 3 AND 200),
  status text NOT NULL DEFAULT 'working' CHECK (status IN ('working', 'done', 'skipped', 'failed')),
  code text CHECK (code ~ '^[a-z_]{1,40}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  UNIQUE (account_id, id),
  UNIQUE (connection_id, dedupe_key),
  FOREIGN KEY (account_id, connection_id) REFERENCES email_tool_connections(account_id, id) ON DELETE CASCADE
);
CREATE INDEX email_tool_pushes_connection_idx ON email_tool_pushes (account_id, connection_id, created_at DESC);
ALTER TABLE email_tool_pushes ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_tool_pushes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON email_tool_pushes FROM PUBLIC;
CREATE POLICY admin_read ON email_tool_pushes FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_all ON email_tool_pushes FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON email_tool_pushes TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON email_tool_pushes TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON email_tool_pushes FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- The app role already has table-level UPDATE on web_forms.
ALTER TABLE web_forms ADD COLUMN email_tool_email_field text, ADD COLUMN email_tool_consent_field text;
ALTER TABLE web_forms ADD CONSTRAINT web_forms_email_tool_fields_check CHECK (
  (email_tool_email_field IS NULL OR email_tool_email_field ~ '^[A-Za-z0-9_-]{1,64}$')
  AND (email_tool_consent_field IS NULL OR email_tool_consent_field ~ '^[A-Za-z0-9_-]{1,64}$')) NOT VALID;

COMMIT;
