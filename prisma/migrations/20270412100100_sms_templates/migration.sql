-- v2.3-a: the DLT templates a workspace may send, exactly as approved on the DLT portal. Members read, admins write. A template is
-- archived, never deleted, so an old send keeps its name. variables is [{"name","tag"}], in the order of the {#...#} marks in body.
-- New, empty table. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270412100100_sms_templates.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE sms_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  variables jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(variables) = 'array' AND jsonb_array_length(variables) <= 10),
  dlt_template_id text NOT NULL CHECK (dlt_template_id ~ '^[0-9]{10,25}$'),
  category text NOT NULL CHECK (category IN ('promotional', 'service_implicit', 'transactional')),
  is_code boolean NOT NULL DEFAULT false,
  sender_id uuid NOT NULL,
  -- The only host a link in this template may have (lower case).
  url_host text CHECK (url_host ~ '^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$'),
  tested_at timestamptz,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, sender_id) REFERENCES sms_senders(account_id, id)
);
CREATE UNIQUE INDEX sms_templates_dlt_id_key ON sms_templates (account_id, dlt_template_id) WHERE archived_at IS NULL;
CREATE INDEX sms_templates_sender_idx ON sms_templates (account_id, sender_id);
ALTER TABLE sms_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE sms_templates FORCE ROW LEVEL SECURITY;
REVOKE ALL ON sms_templates FROM PUBLIC;
CREATE POLICY tenant_read ON sms_templates FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY admin_insert ON sms_templates FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_update ON sms_templates FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
-- The worker records only that a test went out.
CREATE POLICY worker_update ON sms_templates FOR UPDATE TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT, UPDATE ON sms_templates TO bodhinox_app;
GRANT SELECT, UPDATE (tested_at) ON sms_templates TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON sms_templates FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
