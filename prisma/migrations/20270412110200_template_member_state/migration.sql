-- A02 (232): which message templates a member starred and when they last sent one from the inbox. Ids and times only. A new
-- table, so no existing row is touched. Its keys to message_templates and account_memberships are in 20270412110300 and
-- 20270412110400 (one table lock per file). Each member reads and writes only their own rows; the worker has no access.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270412110200_template_member_state, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE template_member_state (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  template_id uuid NOT NULL,
  starred_at timestamptz,
  last_used_at timestamptz,
  PRIMARY KEY (account_id, user_id, template_id)
);
CREATE INDEX template_member_state_template_idx ON template_member_state (account_id, template_id);

ALTER TABLE template_member_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE template_member_state FORCE ROW LEVEL SECURITY;
REVOKE ALL ON template_member_state FROM PUBLIC;
CREATE POLICY own_rows ON template_member_state FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id())
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id());
GRANT SELECT, INSERT, UPDATE (starred_at, last_used_at) ON template_member_state TO bodhinox_app;
COMMIT;
