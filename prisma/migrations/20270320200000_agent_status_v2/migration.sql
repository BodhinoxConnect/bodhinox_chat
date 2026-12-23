-- v3.0-d (agent status, switch AGENT_STATUS_V2_ENABLED, off by default).
--
-- member_presence.manual_busy: the member is Busy (set by PUT /api/presence/status for the caller's own row, or by an
--   admin with PUT /api/presence/status/member). Automatic assignment passes them by. It stands next to manual_away;
--   the writers never leave both true. touch_presence is unchanged: a Busy member's heartbeats still report activity.
-- admin_presence_insert, admin_presence_update: an admin or owner may write any member's row of their own workspace.
--   The existing own_presence_write policy (own row only) still covers everyone else.
--
-- Additive: one column with a constant default (no table rewrite) and two permissive policies for the app role. The
-- table-level grants to bodhinox_app and bodhinox_worker already cover the new column.
-- If the table is busy this fails with nothing applied: run
--   prisma migrate resolve --rolled-back 20270320200000_agent_status_v2
-- and deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE member_presence ADD COLUMN IF NOT EXISTS manual_busy boolean NOT NULL DEFAULT false;

CREATE POLICY admin_presence_insert ON member_presence FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin')); -- additive-exception: admins set a member's status (v3.0-d), brief catalog lock on a small table
CREATE POLICY admin_presence_update ON member_presence FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin')); -- additive-exception: admins set a member's status (v3.0-d), brief catalog lock on a small table

COMMIT;
