-- Backlog 367 (MEMBER_AI_LIMITS_ENABLED, off by default): a member's own monthly limit in AI tokens. No row = the workspace's default
-- for members (ai_workspace_settings.member_monthly_tokens), and without one no limit. Admins and owners read and write, the worker
-- (which holds AI usage) reads. Additive: one new table. A limit goes with the membership (key in the next file) and the workspace.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE ai_member_limits (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  monthly_tokens bigint NOT NULL CHECK (monthly_tokens > 0),
  -- Audit identity only (no foreign key).
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, user_id)
);

ALTER TABLE ai_member_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_member_limits FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ai_member_limits FROM PUBLIC;
CREATE POLICY admin_rows ON ai_member_limits FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND updated_by = app_user_id());
CREATE POLICY worker_read ON ai_member_limits FOR SELECT TO bodhinox_worker
  USING (account_id = app_account_id());
GRANT SELECT, INSERT, DELETE, UPDATE (monthly_tokens, updated_by, updated_at) ON ai_member_limits TO bodhinox_app;
GRANT SELECT ON ai_member_limits TO bodhinox_worker;

COMMIT;
