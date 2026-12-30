-- Backlog 315 (availability): whether a workspace records when its members are online, away or busy, and the lines recorded.
-- Nothing is recorded until an owner or admin turns it on (TEAM_REPORTS_ENABLED offers it); the triggers come in 20270411060200.
--
-- presence_recording     one row per workspace that ever turned it on. since: when it was last turned on. changed_at, changed_by: the
--                        last change. Every member may read it (the note on their profile); owners and admins change it.
-- member_presence_spans  one line per stretch of one state of one member. ended_at empty: the line is open; a reader ends it at the
--                        member's last report when that is more than 75 seconds ago.
--                          online  Bodhinox was open and the member had not set Away or Busy
--                          away    the member had set Away
--                          busy    the member had set Busy
--                        Only the triggers write them: no role may insert or change a line. A member reads their own, owners and
--                        admins all. Owners and admins may delete them; the worker deletes those older than 400 days (data-retention.ts).
-- The key to the membership, which also removes the lines of somebody who leaves, comes in 20270411060100.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270411060000_presence_recording, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE presence_recording (
  account_id uuid PRIMARY KEY DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  enabled boolean NOT NULL,
  since timestamptz NOT NULL DEFAULT now(),
  changed_at timestamptz NOT NULL DEFAULT now(),
  changed_by uuid
);

ALTER TABLE presence_recording ENABLE ROW LEVEL SECURITY;
ALTER TABLE presence_recording FORCE ROW LEVEL SECURITY;
REVOKE ALL ON presence_recording FROM PUBLIC;
CREATE POLICY tenant_read ON presence_recording FOR SELECT TO bodhinox_app USING (account_id = app_account_id());
CREATE POLICY admin_insert ON presence_recording FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_update ON presence_recording FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE (enabled, since, changed_at, changed_by) ON presence_recording TO bodhinox_app;

CREATE TABLE member_presence_spans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL,
  user_id uuid NOT NULL,
  status text NOT NULL CONSTRAINT member_presence_spans_status_check CHECK (status IN ('online','away','busy')),
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  CONSTRAINT member_presence_spans_order_check CHECK (ended_at >= started_at)
);
CREATE INDEX member_presence_spans_member_idx ON member_presence_spans (account_id, user_id, started_at);
-- One open line per member.
CREATE UNIQUE INDEX member_presence_spans_open_key ON member_presence_spans (account_id, user_id) WHERE ended_at IS NULL;

ALTER TABLE member_presence_spans ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_presence_spans FORCE ROW LEVEL SECURITY;
REVOKE ALL ON member_presence_spans FROM PUBLIC;
CREATE POLICY own_or_admin_read ON member_presence_spans FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND (user_id = app_user_id() OR app_write_allowed('admin')));
CREATE POLICY admin_delete ON member_presence_spans FOR DELETE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_read ON member_presence_spans FOR SELECT TO bodhinox_worker USING (account_id = app_account_id());
CREATE POLICY worker_delete ON member_presence_spans FOR DELETE TO bodhinox_worker USING (account_id = app_account_id());
GRANT SELECT, DELETE ON member_presence_spans TO bodhinox_app, bodhinox_worker;

-- For the trigger functions only, which run as the owner and name the workspace themselves.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY presence_recording_owner ON presence_recording FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
  EXECUTE format('CREATE POLICY presence_spans_owner ON member_presence_spans FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

COMMIT;
