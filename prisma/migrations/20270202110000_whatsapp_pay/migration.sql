-- v2.1-a: WhatsApp Pay foundation (India, Razorpay gateway). Additive.
--
-- whatsapp_pay_configs: one row per WhatsApp number: the payment configuration
-- name the owner created in WhatsApp Manager, goods type, and the business name
-- and address every order item carries (no catalogue). Admins write, agents read.
-- No secrets: the Razorpay keys stay in payment_providers.
--
-- whatsapp_pay_requests: one row per order_details ("Review and pay") message.
-- The row is claimed ('claimed') BEFORE Meta is called; only the worker role may
-- change it afterwards (sent / rejected / unknown here, paid / failed /
-- cancelled / expired from v2.1-b). The app role can only insert a fresh
-- 'claimed' row and read: it can never mark anything sent or paid. Financial
-- records: no retention sweep, removed with the workspace. Ids, amounts and the
-- agent's own message text only.
--
-- customer_payments.whatsapp_pay_request_id: links a verified payment to its
-- request (used by v2.1-b's settlement). The FK is added NOT VALID and
-- validated in 20270202110100_whatsapp_pay_validate.
SET LOCAL lock_timeout = '5s';

-- ================================================================ configs
CREATE TABLE whatsapp_pay_configs (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  whatsapp_config_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  gateway text NOT NULL DEFAULT 'razorpay' CHECK (gateway IN ('razorpay')),
  configuration_name text NOT NULL CHECK (configuration_name ~ '^[A-Za-z0-9_.-]{1,60}$'),
  goods_type text NOT NULL CHECK (goods_type IN ('digital-goods','physical-goods')),
  country_of_origin text NOT NULL DEFAULT 'India' CHECK (char_length(country_of_origin) BETWEEN 2 AND 60),
  importer_name text NOT NULL CHECK (char_length(importer_name) BETWEEN 1 AND 200),
  importer_address jsonb NOT NULL CHECK (jsonb_typeof(importer_address) = 'object' AND pg_column_size(importer_address) <= 2048),
  verified_status text NOT NULL DEFAULT 'unchecked' CHECK (verified_status IN ('unchecked','active','needs_connecting','needs_testing')),
  verified_at timestamptz,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, whatsapp_config_id),
  FOREIGN KEY (account_id, whatsapp_config_id) REFERENCES whatsapp_config(account_id, id) ON DELETE CASCADE
);

ALTER TABLE whatsapp_pay_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_pay_configs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_pay_configs FROM PUBLIC;
CREATE POLICY tenant_read ON whatsapp_pay_configs FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY tenant_write ON whatsapp_pay_configs FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_read ON whatsapp_pay_configs FOR SELECT TO bodhinox_worker
  USING (account_id = app_account_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON whatsapp_pay_configs TO bodhinox_app;
GRANT SELECT ON whatsapp_pay_configs TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON whatsapp_pay_configs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ================================================================ requests
CREATE TABLE whatsapp_pay_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  -- Meta's order_details reference_id: unique per business, at most 35 characters.
  reference_id text NOT NULL UNIQUE CHECK (reference_id ~ '^wp_[A-Za-z0-9_-]{32}$'),
  gateway text NOT NULL DEFAULT 'razorpay' CHECK (gateway IN ('razorpay')),
  -- Nullable so removing a number never deletes a money record; required at insert by tenant_insert.
  whatsapp_config_id uuid,
  configuration_name text NOT NULL CHECK (char_length(configuration_name) BETWEEN 1 AND 60),
  goods_type text NOT NULL CHECK (goods_type IN ('digital-goods','physical-goods')),
  currency text NOT NULL CHECK (currency = 'INR'),
  -- Rs 1 to Rs 5,00,000 (the UPI limit), in paise.
  amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 100 AND 50000000),
  subtotal_minor bigint NOT NULL CHECK (subtotal_minor > 0),
  tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  shipping_minor bigint NOT NULL DEFAULT 0 CHECK (shipping_minor >= 0),
  discount_minor bigint NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 50
    AND pg_column_size(items) <= 16384),
  body_text text NOT NULL CHECK (char_length(body_text) BETWEEN 1 AND 1024),
  -- Physical goods: the shipping beneficiary as sent, so an interrupted send is rebuilt from the row (v2.1-c).
  beneficiary jsonb CHECK (beneficiary IS NULL OR (jsonb_typeof(beneficiary) = 'object' AND pg_column_size(beneficiary) <= 4096)),
  contact_id uuid,
  conversation_id uuid,
  order_id uuid,
  appointment_id uuid,
  flow_run_id uuid,
  node_key text CHECK (node_key IS NULL OR char_length(node_key) <= 200),
  -- claimed: taken before Meta is called; sent: bubble accepted, waiting for payment;
  -- rejected: Meta refused the send; unknown: send outcome unclear (never re-sent);
  -- paid / failed / cancelled / expired: set by the worker from verified payment events (v2.1-b).
  status text NOT NULL DEFAULT 'claimed'
    CHECK (status IN ('claimed','sent','paid','failed','cancelled','expired','rejected','unknown')),
  failure_code text CHECK (failure_code IS NULL OR failure_code ~ '^[a-z0-9_]{1,64}$'),
  wa_message_id text CHECK (wa_message_id IS NULL OR char_length(wa_message_id) <= 200),
  sent_at timestamptz,
  paid_at timestamptz,
  expires_at timestamptz,
  last_event_at timestamptz,
  reconcile_checked_at timestamptz,
  -- The tenant's Razorpay key id when the request was claimed, stamped by the trigger below.
  provider_key_id text CHECK (provider_key_id IS NULL OR char_length(provider_key_id) BETWEEN 1 AND 100),
  provider_payment_id text CHECK (provider_payment_id IS NULL OR provider_payment_id ~ '^pay_[A-Za-z0-9]{1,40}$'),
  provider_order_id text CHECK (provider_order_id IS NULL OR char_length(provider_order_id) <= 64),
  order_status text CHECK (order_status IS NULL OR order_status IN ('processing','partially_shipped','shipped','completed','canceled')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_pay_requests_totals_check
    CHECK (amount_minor = subtotal_minor + tax_minor + shipping_minor - discount_minor),
  UNIQUE (account_id, id),
  CONSTRAINT whatsapp_pay_requests_config_fkey FOREIGN KEY (account_id, whatsapp_config_id)
    REFERENCES whatsapp_config(account_id, id) ON DELETE SET NULL (whatsapp_config_id),
  CONSTRAINT whatsapp_pay_requests_contact_fkey FOREIGN KEY (account_id, contact_id)
    REFERENCES contacts(account_id, id) ON DELETE SET NULL (contact_id),
  CONSTRAINT whatsapp_pay_requests_conversation_fkey FOREIGN KEY (account_id, conversation_id)
    REFERENCES conversations(account_id, id) ON DELETE SET NULL (conversation_id),
  CONSTRAINT whatsapp_pay_requests_order_fkey FOREIGN KEY (account_id, order_id)
    REFERENCES orders(account_id, id) ON DELETE SET NULL (order_id),
  CONSTRAINT whatsapp_pay_requests_appointment_fkey FOREIGN KEY (account_id, appointment_id)
    REFERENCES appointments(account_id, id) ON DELETE SET NULL (appointment_id),
  CONSTRAINT whatsapp_pay_requests_flow_run_fkey FOREIGN KEY (account_id, flow_run_id)
    REFERENCES flow_runs(account_id, id) ON DELETE SET NULL (flow_run_id)
);

CREATE INDEX whatsapp_pay_requests_account_created_idx ON whatsapp_pay_requests (account_id, created_at DESC);
CREATE INDEX whatsapp_pay_requests_conversation_idx ON whatsapp_pay_requests (account_id, conversation_id)
  WHERE conversation_id IS NOT NULL;
CREATE INDEX whatsapp_pay_requests_order_idx ON whatsapp_pay_requests (account_id, order_id)
  WHERE order_id IS NOT NULL;
CREATE INDEX whatsapp_pay_requests_open_idx ON whatsapp_pay_requests (account_id, status, updated_at)
  WHERE status IN ('claimed','sent','unknown');
CREATE UNIQUE INDEX whatsapp_pay_requests_payment_uidx ON whatsapp_pay_requests (account_id, provider_payment_id)
  WHERE provider_payment_id IS NOT NULL;

ALTER TABLE whatsapp_pay_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_pay_requests FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_pay_requests FROM PUBLIC;
CREATE POLICY tenant_read ON whatsapp_pay_requests FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY tenant_insert ON whatsapp_pay_requests FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('agent') AND status = 'claimed'
    AND whatsapp_config_id IS NOT NULL AND paid_at IS NULL AND provider_payment_id IS NULL
    AND wa_message_id IS NULL AND sent_at IS NULL);
CREATE POLICY worker_all ON whatsapp_pay_requests FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- No UPDATE or DELETE for the app role: it can never mark a request sent or paid.
GRANT SELECT, INSERT ON whatsapp_pay_requests TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON whatsapp_pay_requests TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON whatsapp_pay_requests
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE FUNCTION whatsapp_pay_requests_stamp_key() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.provider_key_id := (SELECT p.key_id FROM payment_providers p
    WHERE p.account_id = NEW.account_id AND p.provider = 'razorpay');
  RETURN NEW;
END $$;
CREATE TRIGGER whatsapp_pay_requests_stamp_key BEFORE INSERT ON whatsapp_pay_requests
  FOR EACH ROW EXECUTE FUNCTION whatsapp_pay_requests_stamp_key();

-- ================================================================ customer payments (additive)
ALTER TABLE customer_payments ADD COLUMN whatsapp_pay_request_id uuid;
ALTER TABLE customer_payments ADD CONSTRAINT customer_payments_whatsapp_pay_request_fkey
  FOREIGN KEY (account_id, whatsapp_pay_request_id) REFERENCES whatsapp_pay_requests(account_id, id)
  ON DELETE SET NULL (whatsapp_pay_request_id) NOT VALID;
-- Its partial index is built CONCURRENTLY in 20270202110200_customer_payments_wa_pay_idx.
