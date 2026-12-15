-- Batch 8 (Tech Provider): what WhatsApp messages cost each workspace at Meta.
--
-- messages.pricing_category / pricing_type / pricing_billable: the `pricing` object of the first status
-- webhook that shows the message reached the customer (delivered, or read when that came first), as Meta
-- sent it (category such as marketing/utility/authentication/service, type regular/free_customer_service/
-- free_entry_point). Later statuses never overwrite it. Nullable, no backfill, no constraint (so adding them
-- does not scan the table): values are checked in code (src/lib/whatsapp/ingest.ts).
--
-- whatsapp_message_costs: Meta's own daily figures from the WABA's pricing_analytics field (volume of
-- delivered messages and approximate cost in the WABA's currency), per workspace, WABA, day, pricing
-- category, pricing type and country. Written only by the daily whatsapp.message_cost_sync worker job as an
-- idempotent upsert of the last 35 days. Spend is billing-class: owners and admins read it, like
-- analytics_daily_ai_usage. Ids, counts and money only: no customer content. Goes with its workspace.
SET LOCAL lock_timeout = '5s';

ALTER TABLE messages ADD COLUMN pricing_category text;
ALTER TABLE messages ADD COLUMN pricing_type text;
ALTER TABLE messages ADD COLUMN pricing_billable boolean;

CREATE TABLE whatsapp_message_costs (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  waba_id text NOT NULL CHECK (waba_id ~ '^[0-9]{1,32}$'),
  day date NOT NULL,
  category text NOT NULL CHECK (category ~ '^[a-z_]{1,40}$'),
  pricing_type text NOT NULL CHECK (pricing_type ~ '^[a-z_]{1,40}$'),
  country text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  volume bigint NOT NULL CHECK (volume >= 0),
  cost numeric(18,6) CHECK (cost IS NULL OR cost >= 0),
  currency text CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, waba_id, day, category, pricing_type, country)
);

ALTER TABLE whatsapp_message_costs ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_message_costs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_message_costs FROM PUBLIC;
CREATE POLICY tenant_read ON whatsapp_message_costs FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_write ON whatsapp_message_costs FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON whatsapp_message_costs TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON whatsapp_message_costs TO bodhinox_worker;
