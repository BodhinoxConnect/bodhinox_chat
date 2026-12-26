-- S8 (import history): one row per contact import, added to by each batch of the same file (src/lib/contacts/import-runs.ts).
-- Counts and the file's name only: no row content and no numbers. client_import_id is made by the member's app or browser
-- and is unique per member and workspace, so an id used by someone else never reaches their run. created_by has no key on
-- purpose: the history stays when the member leaves, like an audit row. Read by any member of the workspace; a member
-- writes only their own runs. Additive: one new table.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE contact_import_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  created_by uuid NOT NULL,
  client_import_id uuid NOT NULL,
  source text NOT NULL CONSTRAINT contact_import_runs_source_check CHECK (source IN ('csv', 'phone', 'website')),
  file_name text CONSTRAINT contact_import_runs_file_name_check CHECK (char_length(file_name) <= 200),
  total_rows integer CONSTRAINT contact_import_runs_total_check CHECK (total_rows > 0),
  imported integer NOT NULL DEFAULT 0,
  updated integer NOT NULL DEFAULT 0,
  skipped integer NOT NULL DEFAULT 0,
  last_batch integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_batch_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, created_by, client_import_id)
);
-- The list, newest first.
CREATE INDEX contact_import_runs_list_idx ON contact_import_runs (account_id, created_at DESC, id DESC);

ALTER TABLE contact_import_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_import_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON contact_import_runs FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY own_insert ON contact_import_runs FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND created_by = app_user_id() AND app_write_allowed('agent'));
CREATE POLICY own_update ON contact_import_runs FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND created_by = app_user_id() AND app_write_allowed('agent'))
  WITH CHECK (account_id = app_account_id() AND created_by = app_user_id() AND app_write_allowed('agent'));
GRANT SELECT, INSERT, UPDATE ON contact_import_runs TO bodhinox_app;

COMMIT;
