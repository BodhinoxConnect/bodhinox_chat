-- v1.4-a: what happened to each step of a cart reminder series.
--
-- storefront_session_reminders: one row per shop session and step. A settled row is never sent again. reason is a code and
--   coupon_code the step's own single-use code (reused when the job is retried); no message text, link or phone number.
-- Agents read, only the worker writes. New, empty table, so plain checks and a plain index are fine. The key to
-- storefront_sessions follows in 20270220500030; a row goes with its session, so no retention sweep is needed.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270220500020_storefront_session_reminders.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE storefront_session_reminders (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  session_id uuid NOT NULL,
  step smallint NOT NULL CHECK (step BETWEEN 1 AND 3),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','skipped','failed','outcome_unknown')),
  reason text CHECK (reason IS NULL OR reason ~ '^[a-z0-9_]{1,64}$'),
  coupon_code text CHECK (coupon_code IS NULL OR coupon_code ~ '^[A-Z0-9_-]{3,32}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  PRIMARY KEY (account_id, session_id, step)
);
-- The 30-day counts on the settings card.
CREATE INDEX storefront_session_reminders_created_idx ON storefront_session_reminders (account_id, created_at);

ALTER TABLE storefront_session_reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE storefront_session_reminders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON storefront_session_reminders FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY worker_write ON storefront_session_reminders FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON storefront_session_reminders TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON storefront_session_reminders TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON storefront_session_reminders
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
