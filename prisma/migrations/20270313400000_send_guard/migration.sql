-- ie-a (quiet hours and a per-person limit for automated marketing): the workspace's two settings, and one row per
-- guarded marketing send that took a slot of the person's weekly limit.
--
-- send_guard_settings: admins write it, members and the worker read it; no row means the defaults (21:00 to 09:00, no limit).
-- send_guard_ledger: ids only, no content. The worker adds a row under a per-contact lock before the send's outbound intent
-- is claimed and removes it only when the send was definitely not sent, so an unclear send stays counted. Kept 30 days.
--
-- Additive: two new empty tables. Read only while SEND_GUARD_ENABLED is on.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270313400000_send_guard.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE send_guard_settings (
  account_id uuid PRIMARY KEY DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  quiet_hours_enabled boolean NOT NULL DEFAULT true,
  -- Minutes after local midnight; start > end spans midnight.
  quiet_start smallint NOT NULL DEFAULT 1260 CHECK (quiet_start BETWEEN 0 AND 1439),
  quiet_end smallint NOT NULL DEFAULT 540 CHECK (quiet_end BETWEEN 0 AND 1439),
  -- Marketing messages per person in 7 days; NULL = no limit.
  weekly_marketing_limit smallint CHECK (weekly_marketing_limit IS NULL OR weekly_marketing_limit BETWEEN 1 AND 50),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT send_guard_settings_hours_differ CHECK (quiet_start <> quiet_end)
);

ALTER TABLE send_guard_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE send_guard_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON send_guard_settings FOR SELECT TO bodhinox_app, bodhinox_worker USING (account_id = app_account_id());
CREATE POLICY tenant_write ON send_guard_settings FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE ON send_guard_settings TO bodhinox_app;
GRANT SELECT ON send_guard_settings TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON send_guard_settings FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE send_guard_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL,
  guard_key text NOT NULL CHECK (char_length(guard_key) BETWEEN 1 AND 300),
  source text NOT NULL CHECK (source IN ('campaign','sequence','flow','automation','store_rule')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT send_guard_ledger_key UNIQUE (account_id, guard_key),
  CONSTRAINT send_guard_ledger_contact_fkey FOREIGN KEY (account_id, contact_id) REFERENCES contacts(account_id, id) ON DELETE CASCADE
);
CREATE INDEX send_guard_ledger_contact_idx ON send_guard_ledger (account_id, contact_id, created_at);

ALTER TABLE send_guard_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE send_guard_ledger FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON send_guard_ledger FOR SELECT TO bodhinox_app, bodhinox_worker USING (account_id = app_account_id());
CREATE POLICY worker_write ON send_guard_ledger FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON send_guard_ledger TO bodhinox_app;
GRANT SELECT, INSERT, DELETE ON send_guard_ledger TO bodhinox_worker;

COMMIT;
