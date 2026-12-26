-- Backlog 321: Meta's WhatsApp figures per number, and which days were read. Nothing writes or reads these tables unless
-- WHATSAPP_SPEND_REPORT_ENABLED is "true".
--
-- whatsapp_number_costs  what Meta reported per number, day, category and type. A table of its own on purpose: three places add up
--                        whatsapp_message_costs, and rows per number in there would count the same money twice.
-- whatsapp_cost_reads    one row per WhatsApp account and day that was read, also for a day without messages: so the first reading
--                        knows where to go on, and a day whose answer was cut off can be marked.
--                          known             the figures stored for the day can be shown; false: whose they are is not certain
--                          complete          Meta's answer by country was read to its end
--                          numbers_complete  the same for the answer by number; empty: not read by number yet
--                          own_numbers_only  only this workspace's own numbers were counted
--                          tries             how often an older day was asked for without a whole answer
--
-- Ids, counts and approximate money only. The worker writes; owners and admins read. Kept for 25 months (data-retention.ts).
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270411040000_whatsapp_number_costs, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE whatsapp_number_costs (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  waba_id text NOT NULL CHECK (waba_id ~ '^[0-9]{1,32}$'),
  whatsapp_config_id uuid NOT NULL,
  day date NOT NULL,
  category text NOT NULL CHECK (category ~ '^[a-z_]{1,40}$'),
  pricing_type text NOT NULL CHECK (pricing_type ~ '^[a-z_]{1,40}$'),
  volume bigint NOT NULL CHECK (volume >= 0),
  -- Empty: Meta sent no amount. Never zero for that.
  cost numeric(18,6) CHECK (cost IS NULL OR cost >= 0),
  currency text CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, day, waba_id, whatsapp_config_id, category, pricing_type)
);

ALTER TABLE whatsapp_number_costs ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_number_costs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_number_costs FROM PUBLIC;
CREATE POLICY tenant_read ON whatsapp_number_costs FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_write ON whatsapp_number_costs FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON whatsapp_number_costs TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON whatsapp_number_costs TO bodhinox_worker;

CREATE TABLE whatsapp_cost_reads (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  waba_id text NOT NULL CHECK (waba_id ~ '^[0-9]{1,32}$'),
  day date NOT NULL,
  known boolean NOT NULL DEFAULT true,
  complete boolean NOT NULL,
  numbers_complete boolean,
  own_numbers_only boolean NOT NULL,
  tries smallint NOT NULL DEFAULT 0,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, waba_id, day)
);

ALTER TABLE whatsapp_cost_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_cost_reads FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_cost_reads FROM PUBLIC;
CREATE POLICY tenant_read ON whatsapp_cost_reads FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_write ON whatsapp_cost_reads FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON whatsapp_cost_reads TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON whatsapp_cost_reads TO bodhinox_worker;
COMMIT;
