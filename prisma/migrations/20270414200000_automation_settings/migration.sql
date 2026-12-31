-- A06 (123, 135), read only while FLOW_MANAGE_TOOLS_ENABLED is on: one row for each workspace, none = today's behaviour.
--   keyword_replies_off         no flow and no older rule starts because of a word in a chat message.
--   keyword_replies_changed_at  when and by whom that switch was last changed (a change of the order does not touch them).
--   keyword_replies_changed_by
--   flow_order                  the flows in the order they are asked, first first; it counts only inside one kind of trigger.
--                               Ids of flows that are gone are ignored when reading and dropped at the next change.
-- Members read, admins write, the worker only reads, nobody deletes. A new table: no existing row is touched.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270414200000_automation_settings, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE automation_settings (
  account_id uuid PRIMARY KEY DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  keyword_replies_off boolean NOT NULL DEFAULT false,
  keyword_replies_changed_at timestamptz,
  keyword_replies_changed_by uuid,
  flow_order uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(flow_order) <= 500)
);

ALTER TABLE automation_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE automation_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON automation_settings FROM PUBLIC;
CREATE POLICY tenant_read ON automation_settings FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY admin_insert ON automation_settings FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_update ON automation_settings FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT ON automation_settings TO bodhinox_app, bodhinox_worker;
GRANT INSERT (account_id) ON automation_settings TO bodhinox_app;
GRANT UPDATE (keyword_replies_off, keyword_replies_changed_at, keyword_replies_changed_by, flow_order) ON automation_settings TO bodhinox_app;
COMMIT;
