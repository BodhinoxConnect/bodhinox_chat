-- v3.1-d: the teams a message template is limited to. No row for a template means everyone may use it; with rows, agents and
-- viewers must be in one of the teams (owners, admins and the worker are never limited). Ids only. A new table, so no existing row
-- is touched. Its keys to message_templates and teams are in 20270321300200 and 20270321300300 (one table lock per file).
-- Members read, admins write, the worker reads; forced RLS keeps every row in its own workspace.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270321300100_template_team_limits, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE template_team_limits (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  template_id uuid NOT NULL,
  team_id uuid NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, template_id, team_id)
);
CREATE INDEX template_team_limits_team_idx ON template_team_limits (account_id, team_id);

ALTER TABLE template_team_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE template_team_limits FORCE ROW LEVEL SECURITY;
REVOKE ALL ON template_team_limits FROM PUBLIC;
CREATE POLICY tenant_read ON template_team_limits FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON template_team_limits FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, DELETE ON template_team_limits TO bodhinox_app;
GRANT SELECT ON template_team_limits TO bodhinox_worker;
COMMIT;
