-- v2.3-d: the backup rule of each kind of built-in order message (order_messages.kind); no row means no backup. Members read, admins write.
-- New, empty table, in its own file so that commerce_event_rules (20270414100200) is never locked together with accounts.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270414100300_order_message_fallbacks.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE order_message_fallbacks (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind ~ '^[a-z_]{1,40}$'),
  rule jsonb NOT NULL CHECK (jsonb_typeof(rule) = 'object' AND octet_length(rule::text) <= 20000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, kind)
);
ALTER TABLE order_message_fallbacks ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_message_fallbacks FORCE ROW LEVEL SECURITY;
REVOKE ALL ON order_message_fallbacks FROM PUBLIC;
CREATE POLICY tenant_read ON order_message_fallbacks FOR SELECT TO bodhinox_app, bodhinox_worker USING (account_id = app_account_id());
CREATE POLICY admin_insert ON order_message_fallbacks FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_update ON order_message_fallbacks FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin')) WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_delete ON order_message_fallbacks FOR DELETE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE (rule), DELETE ON order_message_fallbacks TO bodhinox_app;
GRANT SELECT ON order_message_fallbacks TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON order_message_fallbacks FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
