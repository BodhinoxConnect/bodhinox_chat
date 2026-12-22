-- ie-d: one approved WhatsApp template for a person who fills in a Meta lead form.
-- meta_lead_followup_rules: per form, the template an admin chose and the admin's recorded confirmation that the form
-- tells people they will get WhatsApp messages (a rule can not be on without it).
-- meta_lead_followups: one row per lead that got a decision. Ids and codes only, no customer content.
-- New tables, so no existing row is touched; nothing reads them unless AD_LEAD_FOLLOWUP_ENABLED is "true". The key to
-- meta_leads is in 20270313200100 (one table lock per file).
-- Members read. Admins write the rules, only the worker writes the results; forced RLS keeps every row in its workspace.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270313200000_meta_lead_followup, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE meta_lead_followup_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  form_id text NOT NULL CHECK (form_id ~ '^\d{1,32}$'),
  enabled boolean NOT NULL DEFAULT false,
  template_name text NOT NULL CHECK (template_name ~ '^[a-z0-9_]+$' AND char_length(template_name) <= 512),
  template_language text CHECK (char_length(template_language) <= 15),
  -- No foreign key: the number is checked when the rule is saved and again when a message is sent.
  whatsapp_config_id uuid,
  variable_map jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(variable_map) <= 4096),
  consent_confirmed_at timestamptz,
  consent_confirmed_by uuid,
  enabled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, form_id),
  UNIQUE (account_id, id),
  CONSTRAINT meta_lead_followup_rules_consent_check
    CHECK (NOT enabled OR (consent_confirmed_at IS NOT NULL AND enabled_at IS NOT NULL))
);

CREATE TABLE meta_lead_followups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL,
  form_id text CHECK (form_id ~ '^\d{1,32}$'),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','skipped','failed','unclear')),
  reason text CHECK (reason ~ '^[a-z_]{1,40}$'),
  template_name text CHECK (char_length(template_name) <= 512),
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  UNIQUE (account_id, lead_id),
  UNIQUE (account_id, id)
);
CREATE INDEX meta_lead_followups_status_idx ON meta_lead_followups (account_id, status, settled_at DESC);

ALTER TABLE meta_lead_followup_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_lead_followup_rules FORCE ROW LEVEL SECURITY;
REVOKE ALL ON meta_lead_followup_rules FROM PUBLIC;
CREATE POLICY tenant_read ON meta_lead_followup_rules FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON meta_lead_followup_rules FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE, DELETE ON meta_lead_followup_rules TO bodhinox_app;
GRANT SELECT ON meta_lead_followup_rules TO bodhinox_worker;

ALTER TABLE meta_lead_followups ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_lead_followups FORCE ROW LEVEL SECURITY;
REVOKE ALL ON meta_lead_followups FROM PUBLIC;
CREATE POLICY tenant_read ON meta_lead_followups FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON meta_lead_followups FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id())
  WITH CHECK (account_id = app_account_id());
GRANT SELECT ON meta_lead_followups TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON meta_lead_followups TO bodhinox_worker;
COMMIT;
