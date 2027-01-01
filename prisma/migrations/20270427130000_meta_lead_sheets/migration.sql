-- Backlog 55: each new lead of a Meta lead form becomes one row in the Google Sheet an admin chose for that form.
-- meta_lead_sheet_rules: per form, the spreadsheet and its tab. enabled_at: only leads created after it are copied.
-- meta_lead_sheet_rows: one row per lead that got a decision. Ids and codes only, no customer content.
-- New tables, so no existing row is touched; nothing writes them unless AD_LEAD_SHEET_ENABLED is "true". The key to
-- meta_leads is in 20270427130100 (one table lock per file).
-- Members read (the route shows the rules to admins only). Admins write the rules, only the worker writes the results;
-- forced RLS keeps every row in its workspace.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270427130000_meta_lead_sheets, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE meta_lead_sheet_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  form_id text NOT NULL CHECK (form_id ~ '^\d{1,32}$'),
  enabled boolean NOT NULL DEFAULT false,
  spreadsheet_id text NOT NULL CHECK (spreadsheet_id ~ '^[A-Za-z0-9_-]{20,100}$'),
  sheet text NOT NULL CHECK (char_length(sheet) BETWEEN 1 AND 100),
  enabled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, form_id),
  UNIQUE (account_id, id),
  CONSTRAINT meta_lead_sheet_rules_enabled_check CHECK (NOT enabled OR enabled_at IS NOT NULL)
);

CREATE TABLE meta_lead_sheet_rows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL,
  form_id text NOT NULL CHECK (form_id ~ '^\d{1,32}$'),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','added','skipped','failed','unclear')),
  reason text CHECK (reason ~ '^[a-z_]{1,40}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  UNIQUE (account_id, lead_id),
  UNIQUE (account_id, id)
);
CREATE INDEX meta_lead_sheet_rows_form_idx ON meta_lead_sheet_rows (account_id, form_id, settled_at DESC);

ALTER TABLE meta_lead_sheet_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_lead_sheet_rules FORCE ROW LEVEL SECURITY;
REVOKE ALL ON meta_lead_sheet_rules FROM PUBLIC;
CREATE POLICY tenant_read ON meta_lead_sheet_rules FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON meta_lead_sheet_rules FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE, DELETE ON meta_lead_sheet_rules TO bodhinox_app;
GRANT SELECT ON meta_lead_sheet_rules TO bodhinox_worker;

ALTER TABLE meta_lead_sheet_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_lead_sheet_rows FORCE ROW LEVEL SECURITY;
REVOKE ALL ON meta_lead_sheet_rows FROM PUBLIC;
CREATE POLICY tenant_read ON meta_lead_sheet_rows FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON meta_lead_sheet_rows FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id())
  WITH CHECK (account_id = app_account_id());
GRANT SELECT ON meta_lead_sheet_rows TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON meta_lead_sheet_rows TO bodhinox_worker;
COMMIT;
