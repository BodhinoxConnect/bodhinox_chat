-- v3.1-f: what an admin chose for unanswered cash-on-delivery questions, per workspace; no row = off.
--
-- Additive: one new empty table; nothing existing is changed. Its foreign key to accounts briefly blocks writes to accounts.
-- Read only while COD_FOLLOWUP_ENABLED is on (default off).
--   reminder_gap_minutes  from the question to the one reminder.
--   final_gap_minutes     from the reminder to the final step (tag, and the cancel when auto_cancel is on).
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270323100000_cod_followup_settings, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE cod_followup_settings (
  account_id uuid PRIMARY KEY DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  reminder_gap_minutes integer NOT NULL DEFAULT 120 CHECK (reminder_gap_minutes BETWEEN 15 AND 2880),
  final_gap_minutes integer NOT NULL DEFAULT 720 CHECK (final_gap_minutes BETWEEN 30 AND 4320),
  auto_cancel boolean NOT NULL DEFAULT false,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE cod_followup_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE cod_followup_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON cod_followup_settings FOR SELECT TO bodhinox_app, bodhinox_worker USING (account_id = app_account_id());
CREATE POLICY tenant_write ON cod_followup_settings FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE ON cod_followup_settings TO bodhinox_app;
GRANT SELECT ON cod_followup_settings TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON cod_followup_settings FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
COMMIT;
