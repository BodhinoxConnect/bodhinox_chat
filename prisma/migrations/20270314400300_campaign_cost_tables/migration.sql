-- ie-e: the workspace's monthly campaign cost limit, and the ledger both caps are checked against.
-- Amounts are paise of Meta's list prices (an estimate). Written only while CAMPAIGN_COST_CAP_ENABLED is on. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- No row, or a NULL cap: no monthly limit. Admins and owners write it through PUT /api/broadcasts/cost-cap.
CREATE TABLE campaign_cost_settings (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  monthly_cap_minor bigint CHECK (monthly_cap_minor IS NULL OR monthly_cap_minor BETWEEN 100 AND 1000000000),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE campaign_cost_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_cost_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON campaign_cost_settings FROM PUBLIC;
CREATE POLICY tenant_read ON campaign_cost_settings FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON campaign_cost_settings FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE ON campaign_cost_settings TO bodhinox_app;
GRANT SELECT ON campaign_cost_settings TO bodhinox_worker;

-- One row per campaign and calendar month (Asia/Kolkata). broadcast_id has no foreign key on purpose: deleting a
-- campaign must not lower the month's total. Counts and amounts only, no customer content.
CREATE TABLE campaign_cost_spend (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  month date NOT NULL,
  broadcast_id uuid NOT NULL,
  claimed_minor numeric(16,4) NOT NULL DEFAULT 0 CHECK (claimed_minor >= 0),
  messages integer NOT NULL DEFAULT 0,
  unpriced integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, month, broadcast_id)
);
CREATE INDEX campaign_cost_spend_broadcast_idx ON campaign_cost_spend (account_id, broadcast_id);

ALTER TABLE campaign_cost_spend ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_cost_spend FORCE ROW LEVEL SECURITY;
REVOKE ALL ON campaign_cost_spend FROM PUBLIC;
CREATE POLICY tenant_read ON campaign_cost_spend FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON campaign_cost_spend FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON campaign_cost_spend TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON campaign_cost_spend TO bodhinox_worker;

COMMIT;
