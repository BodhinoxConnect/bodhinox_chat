-- ie-f: "pay now instead of cash on delivery" offers and reminders for unpaid payment links.
--
-- Additive: three new empty tables; nothing existing is changed. Their foreign key to accounts briefly blocks writes to accounts. The
-- keys to orders and payment_links follow in files of their own (20270314300100 to 20270314300400), because one transaction must never
-- hold locks on two tables in use. The tables are written only while COD_TO_PREPAID_ENABLED or PAYMENT_REMINDERS_ENABLED is on (both
-- default off).
--   payment_nudge_settings  what an admin chose, per workspace; no row = both off.
--   cod_prepaid_offers      the proof that a cash-on-delivery order may be paid online for less. Only the worker writes
--                           it: a payment below the amount due is credited only against such a row (payments/settle.ts).
--   payment_link_reminders  one row per link and reminder.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270314300000_payment_nudges, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE payment_nudge_settings (
  account_id uuid PRIMARY KEY DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  cod_prepaid_enabled boolean NOT NULL DEFAULT false,
  cod_prepaid_percent_bps integer NOT NULL DEFAULT 500 CHECK (cod_prepaid_percent_bps BETWEEN 1 AND 5000),
  cod_prepaid_valid_hours smallint NOT NULL DEFAULT 6 CHECK (cod_prepaid_valid_hours BETWEEN 1 AND 48),
  cod_prepaid_template_name text,
  cod_prepaid_template_language text,
  reminders_enabled boolean NOT NULL DEFAULT false,
  reminders_enabled_at timestamptz,
  reminder_gap1_minutes integer NOT NULL DEFAULT 180 CHECK (reminder_gap1_minutes BETWEEN 30 AND 10080),
  reminder_gap2_minutes integer CHECK (reminder_gap2_minutes IS NULL OR reminder_gap2_minutes BETWEEN 30 AND 10080),
  reminder_template_name text,
  reminder_template_language text,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_nudge_offer_template_pair CHECK ((cod_prepaid_template_name IS NULL) = (cod_prepaid_template_language IS NULL)),
  CONSTRAINT payment_nudge_reminder_template_pair CHECK ((reminder_template_name IS NULL) = (reminder_template_language IS NULL))
);

ALTER TABLE payment_nudge_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_nudge_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON payment_nudge_settings FOR SELECT TO bodhinox_app, bodhinox_worker USING (account_id = app_account_id());
CREATE POLICY tenant_write ON payment_nudge_settings FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE ON payment_nudge_settings TO bodhinox_app;
GRANT SELECT ON payment_nudge_settings TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON payment_nudge_settings FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE cod_prepaid_offers (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  order_id uuid NOT NULL,
  reference_id text NOT NULL UNIQUE CHECK (reference_id ~ '^co_[A-Za-z0-9_-]{32}$'),
  payment_link_id uuid,
  currency text NOT NULL,
  order_due_minor bigint NOT NULL CHECK (order_due_minor > 0),
  percent_bps integer NOT NULL CHECK (percent_bps BETWEEN 1 AND 5000),
  discount_minor bigint NOT NULL CHECK (discount_minor > 0),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 100),
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','skipped','failed','outcome_unknown')),
  reason text CHECK (reason IS NULL OR char_length(reason) <= 60),
  sent_at timestamptz,
  settled_at timestamptz,
  payment_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cod_prepaid_offers_amounts CHECK (amount_minor = order_due_minor - discount_minor),
  UNIQUE (account_id, id),
  UNIQUE (account_id, order_id) -- the foreign key to orders: 20270314300100
);

ALTER TABLE cod_prepaid_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE cod_prepaid_offers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON cod_prepaid_offers FOR SELECT TO bodhinox_app, bodhinox_worker USING (account_id = app_account_id());
CREATE POLICY worker_write ON cod_prepaid_offers FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON cod_prepaid_offers TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON cod_prepaid_offers TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON cod_prepaid_offers FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE payment_link_reminders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  payment_link_id uuid NOT NULL,
  slot smallint NOT NULL CHECK (slot IN (1, 2)),
  due_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','skipped','blocked','failed','outcome_unknown')),
  reason text CHECK (reason IS NULL OR char_length(reason) <= 60),
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, payment_link_id, slot) -- the foreign key to payment_links: 20270314300300
);

ALTER TABLE payment_link_reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_link_reminders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON payment_link_reminders FOR SELECT TO bodhinox_app, bodhinox_worker USING (account_id = app_account_id());
CREATE POLICY worker_write ON payment_link_reminders FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON payment_link_reminders TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON payment_link_reminders TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON payment_link_reminders FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
