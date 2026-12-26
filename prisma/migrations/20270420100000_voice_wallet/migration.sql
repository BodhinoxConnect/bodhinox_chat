-- ca3-a: prepaid calling balance (AI calling, off by default). Five new tables, and more kinds of staff item in
-- billing_reconciliation_items. All money is whole paise, without GST.
--
-- voice_rate_cards: the price per minute over time, no tenant. Rows are only added (crm_platform_voice_price_set).
-- voice_wallets: one row per workspace. balance_paise moves only when a ledger row is added: no role holds a grant on it, and a trigger
--   refuses every other change, for the table owner too. Its CHECK is the last word against spending more than there is.
-- voice_wallet_ledger: why the balance moved; never changed, and it goes only with its workspace. call_id has no key: a deleted or erased
--   call must not touch the money records.
-- voice_wallet_holds: money kept for a call that has begun, with the price of that moment. Free balance = balance minus open holds.
-- voice_topups: one payment order.
--
-- The balance trigger is AFTER INSERT on purpose: a BEFORE INSERT trigger also runs for a row that ON CONFLICT DO NOTHING then drops, so a
-- repeated webhook would add the money twice.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270420100000_voice_wallet.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE voice_rate_cards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item text NOT NULL CHECK (item ~ '^[a-z_]{1,30}$'),
  paise bigint NOT NULL CHECK (paise BETWEEN 1 AND 100000),
  valid_from timestamptz NOT NULL DEFAULT now(),
  created_by_email text NOT NULL CHECK (char_length(created_by_email) BETWEEN 3 AND 254),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE voice_rate_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_rate_cards FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_rate_cards FROM PUBLIC;
CREATE POLICY price_read ON voice_rate_cards FOR SELECT TO bodhinox_app, bodhinox_worker USING (true);
-- Every column except created_by_email.
GRANT SELECT (id, item, paise, valid_from, created_at) ON voice_rate_cards TO bodhinox_app, bodhinox_worker;

CREATE TABLE voice_wallets (
  account_id uuid PRIMARY KEY DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  balance_paise bigint NOT NULL DEFAULT 0 CONSTRAINT voice_wallets_balance_check CHECK (balance_paise BETWEEN 0 AND 1000000000000),
  daily_cap_paise bigint CHECK (daily_cap_paise > 0),
  monthly_cap_paise bigint CHECK (monthly_cap_paise > 0),
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE voice_wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_wallets FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_wallets FROM PUBLIC;
CREATE POLICY admin_read ON voice_wallets FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_insert ON voice_wallets FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_update ON voice_wallets FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_rows ON voice_wallets FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON voice_wallets TO bodhinox_app, bodhinox_worker;
GRANT INSERT (account_id, daily_cap_paise, monthly_cap_paise, updated_by) ON voice_wallets TO bodhinox_app;
GRANT UPDATE (daily_cap_paise, monthly_cap_paise, updated_by, updated_at) ON voice_wallets TO bodhinox_app;
-- FOR UPDATE needs the UPDATE right on one column.
GRANT INSERT (account_id), UPDATE (updated_at) ON voice_wallets TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON voice_wallets
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE voice_topups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  credit_paise bigint NOT NULL CHECK (credit_paise > 0 AND credit_paise % 100 = 0),
  charge_paise bigint NOT NULL,
  status text NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'paid', 'failed', 'expired')),
  provider_order_id text UNIQUE CHECK (provider_order_id ~ '^order_[A-Za-z0-9]{1,40}$'),
  provider_payment_id text UNIQUE CHECK (provider_payment_id ~ '^pay_[A-Za-z0-9]{1,40}$'),
  created_by uuid,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  CONSTRAINT voice_topups_charge_check CHECK (charge_paise >= credit_paise),
  CONSTRAINT voice_topups_paid_check CHECK (status <> 'paid' OR (provider_payment_id IS NOT NULL AND paid_at IS NOT NULL))
);
CREATE INDEX voice_topups_account_idx ON voice_topups (account_id, created_at DESC);
ALTER TABLE voice_topups ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_topups FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_topups FROM PUBLIC;
CREATE POLICY admin_read ON voice_topups FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_rows ON voice_topups FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON voice_topups TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE (status, provider_order_id, provider_payment_id, paid_at, updated_at) ON voice_topups TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON voice_topups
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE voice_wallet_ledger (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('topup', 'call', 'credit', 'refund', 'correction')),
  amount_paise bigint NOT NULL,
  entry_key text NOT NULL,
  call_id uuid,
  seconds integer,
  paise_per_minute bigint,
  topup_id uuid,
  -- A correction only: staff take back free credit given by mistake. Any other correction takes paid money first, like a call.
  from_credit boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT voice_wallet_ledger_entry_key UNIQUE (account_id, entry_key),
  CONSTRAINT voice_wallet_ledger_topup_fkey FOREIGN KEY (account_id, topup_id) REFERENCES voice_topups (account_id, id),
  CONSTRAINT voice_wallet_ledger_sign_check CHECK (CASE WHEN kind IN ('topup', 'credit') THEN amount_paise > 0 ELSE amount_paise < 0 END),
  CONSTRAINT voice_wallet_ledger_call_check CHECK (CASE WHEN kind = 'call'
    THEN call_id IS NOT NULL AND COALESCE(seconds, 0) > 0 AND COALESCE(paise_per_minute, 0) > 0
    ELSE call_id IS NULL AND seconds IS NULL AND paise_per_minute IS NULL END),
  CONSTRAINT voice_wallet_ledger_from_credit_check CHECK (NOT from_credit OR kind = 'correction'),
  CONSTRAINT voice_wallet_ledger_topup_check CHECK ((kind IN ('topup', 'refund')) = (topup_id IS NOT NULL)),
  -- The key says what the row is for, so one top-up or call can never be written twice under two names.
  CONSTRAINT voice_wallet_ledger_key_check CHECK (CASE kind WHEN 'topup' THEN entry_key = 'topup:' || topup_id::text
    WHEN 'call' THEN entry_key = 'call:' || call_id::text ELSE entry_key ~ '^staff:[0-9a-f-]{36}$' END)
);
CREATE INDEX voice_wallet_ledger_account_idx ON voice_wallet_ledger (account_id, seq DESC);
CREATE INDEX voice_wallet_ledger_topup_idx ON voice_wallet_ledger (account_id, topup_id) WHERE topup_id IS NOT NULL;
ALTER TABLE voice_wallet_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_wallet_ledger FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_wallet_ledger FROM PUBLIC;
CREATE POLICY admin_read ON voice_wallet_ledger FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_read ON voice_wallet_ledger FOR SELECT TO bodhinox_worker
  USING (account_id = app_account_id());
-- Credits, refunds and corrections come from staff only (crm_platform_voice_wallet_entry): no fault in the app can give money away.
CREATE POLICY worker_insert ON voice_wallet_ledger FOR INSERT TO bodhinox_worker
  WITH CHECK (account_id = app_account_id() AND kind IN ('topup', 'call'));
GRANT SELECT ON voice_wallet_ledger TO bodhinox_app, bodhinox_worker;
GRANT INSERT (account_id, kind, amount_paise, entry_key, call_id, seconds, paise_per_minute, topup_id) ON voice_wallet_ledger TO bodhinox_worker;

CREATE TABLE voice_wallet_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  call_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'charged', 'released')),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  paise_per_minute bigint NOT NULL CHECK (paise_per_minute > 0),
  max_seconds integer NOT NULL CHECK (max_seconds > 0),
  seconds integer CHECK (seconds >= 0),
  charged_paise bigint NOT NULL DEFAULT 0,
  reason text CHECK (reason ~ '^[a-z_]{1,40}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  UNIQUE (account_id, call_id),
  CONSTRAINT voice_wallet_holds_charged_check CHECK (charged_paise BETWEEN 0 AND amount_paise AND (state = 'charged') = (charged_paise > 0)),
  CONSTRAINT voice_wallet_holds_settled_check CHECK ((state = 'open') = (settled_at IS NULL))
);
CREATE INDEX voice_wallet_holds_open_idx ON voice_wallet_holds (account_id) WHERE state = 'open';
CREATE INDEX voice_wallet_holds_account_idx ON voice_wallet_holds (account_id, created_at);
ALTER TABLE voice_wallet_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_wallet_holds FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_wallet_holds FROM PUBLIC;
CREATE POLICY admin_read ON voice_wallet_holds FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_rows ON voice_wallet_holds FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON voice_wallet_holds TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE (state, amount_paise, seconds, charged_paise, reason, settled_at) ON voice_wallet_holds TO bodhinox_worker;

-- FORCE RLS binds the owner of the functions here and in the next migration too: without these policies the balance would never move and
-- the console would silently see nothing. Skipped when the owner bypasses RLS anyway.
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY voice_wallet_owner_read ON voice_rate_cards FOR SELECT TO %I USING (true)', current_user);
    EXECUTE format('CREATE POLICY voice_wallet_owner_insert ON voice_rate_cards FOR INSERT TO %I WITH CHECK (true)', current_user);
    EXECUTE format('CREATE POLICY voice_wallet_owner_read ON voice_wallets FOR SELECT TO %I USING (true)', current_user);
    EXECUTE format('CREATE POLICY voice_wallet_owner_insert ON voice_wallets FOR INSERT TO %I WITH CHECK (true)', current_user);
    EXECUTE format('CREATE POLICY voice_wallet_owner_update ON voice_wallets FOR UPDATE TO %I USING (true) WITH CHECK (true)', current_user);
    EXECUTE format('CREATE POLICY voice_wallet_owner_read ON voice_wallet_ledger FOR SELECT TO %I USING (true)', current_user);
    EXECUTE format('CREATE POLICY voice_wallet_owner_insert ON voice_wallet_ledger FOR INSERT TO %I WITH CHECK (true)', current_user);
    EXECUTE format('CREATE POLICY voice_wallet_owner_read ON voice_wallet_holds FOR SELECT TO %I USING (true)', current_user);
    EXECUTE format('CREATE POLICY voice_wallet_owner_read ON voice_topups FOR SELECT TO %I USING (true)', current_user);
    -- Only for the row lock of a refund.
    EXECUTE format('CREATE POLICY voice_wallet_owner_update ON voice_topups FOR UPDATE TO %I USING (true) WITH CHECK (true)', current_user);
  END IF;
END $$;

-- The balance and its ledger row move together or not at all. A top-up's entry must be exactly what that top-up credits, so no fault in the
-- app can add another amount; the key to voice_topups is checked before this.
CREATE FUNCTION voice_wallet_ledger_apply() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.kind = 'topup' AND NOT EXISTS (SELECT 1 FROM voice_topups t
      WHERE t.account_id = NEW.account_id AND t.id = NEW.topup_id AND t.credit_paise = NEW.amount_paise) THEN
    RAISE EXCEPTION 'voice_topup_amount' USING ERRCODE = '23514';
  END IF;
  UPDATE voice_wallets SET balance_paise = balance_paise + NEW.amount_paise WHERE account_id = NEW.account_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'voice_wallet_missing' USING ERRCODE = '23503'; END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION voice_wallet_ledger_apply() FROM PUBLIC;
CREATE TRIGGER voice_wallet_ledger_apply AFTER INSERT ON voice_wallet_ledger
  FOR EACH ROW EXECUTE FUNCTION voice_wallet_ledger_apply();

-- Depth 1 is a statement written directly; the ledger's trigger above arrives here at depth 2.
CREATE FUNCTION voice_wallets_balance_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF pg_trigger_depth() < 2 AND NEW.balance_paise <> (CASE WHEN TG_OP = 'UPDATE' THEN OLD.balance_paise ELSE 0 END) THEN
    RAISE EXCEPTION 'voice_wallets.balance_paise changes only through voice_wallet_ledger' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION voice_wallets_balance_guard() FROM PUBLIC;
CREATE TRIGGER voice_wallets_balance_guard BEFORE INSERT OR UPDATE ON voice_wallets
  FOR EACH ROW EXECUTE FUNCTION voice_wallets_balance_guard();

-- For every role, the owner too. A row may go only when its workspace is already gone: that is the cascade of a purge.
CREATE FUNCTION voice_wallet_ledger_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = OLD.account_id) THEN RETURN OLD; END IF;
  END IF;
  RAISE EXCEPTION 'voice_wallet_ledger is append-only' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION voice_wallet_ledger_append_only() FROM PUBLIC;
CREATE TRIGGER voice_wallet_ledger_append_only BEFORE UPDATE OR DELETE ON voice_wallet_ledger
  FOR EACH ROW EXECUTE FUNCTION voice_wallet_ledger_append_only();
CREATE TRIGGER voice_wallet_ledger_no_truncate BEFORE TRUNCATE ON voice_wallet_ledger -- additive-exception: refuses a truncate, runs none
  FOR EACH STATEMENT EXECUTE FUNCTION voice_wallet_ledger_append_only();

-- A closed hold stays as it is, and an open one may only shrink: more money would need a new look at the free balance.
CREATE FUNCTION voice_wallet_holds_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF OLD.state <> 'open' THEN RAISE EXCEPTION 'voice_wallet_hold_closed' USING ERRCODE = '42501'; END IF;
  IF NEW.amount_paise > OLD.amount_paise THEN RAISE EXCEPTION 'voice_wallet_hold_grows' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION voice_wallet_holds_guard() FROM PUBLIC;
CREATE TRIGGER voice_wallet_holds_guard BEFORE UPDATE ON voice_wallet_holds
  FOR EACH ROW EXECUTE FUNCTION voice_wallet_holds_guard();

-- Two existing tables are locked against writes until COMMIT: accounts, by the foreign keys of the new tables above, and this one. It comes
-- last, so its own lock is the shortest. The rows are checked in the next migration.
ALTER TABLE billing_reconciliation_items DROP CONSTRAINT billing_reconciliation_items_kind_check; -- additive-exception: replaced below by a superset
ALTER TABLE billing_reconciliation_items ADD CONSTRAINT billing_reconciliation_items_kind_check
  CHECK (kind IN ('event_error','intent_unknown','invoice_unissued','state_mismatch','shared_razorpay_key','wallet_mismatch','wallet_left',
    'topup_amount','topup_second_payment','topup_unknown','topup_not_credited','topup_refund_unrecorded','topup_dispute')) NOT VALID;
COMMIT;
