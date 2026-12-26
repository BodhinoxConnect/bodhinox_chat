-- Backlog 79: a number's own daily limit of campaign messages, and campaigns that wait for the next day. Additive; written
--   only while CAMPAIGN_DAILY_LIMIT_ENABLED is on or a number has a limit. The checks are not validated here (no scan);
--   20270411020100 validates them. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411020000_campaign_daily_limit.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- No row, or a NULL per_day: no limit. Admins and owners write it through PUT /api/broadcasts/daily-limit.
CREATE TABLE campaign_number_limits (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  whatsapp_config_id uuid NOT NULL REFERENCES whatsapp_config(id) ON DELETE CASCADE,
  per_day integer CHECK (per_day IS NULL OR per_day BETWEEN 1 AND 1000000),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, whatsapp_config_id)
);
ALTER TABLE campaign_number_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_number_limits FORCE ROW LEVEL SECURITY;
REVOKE ALL ON campaign_number_limits FROM PUBLIC;
CREATE POLICY tenant_read ON campaign_number_limits FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON campaign_number_limits FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE ON campaign_number_limits TO bodhinox_app;
GRANT SELECT ON campaign_number_limits TO bodhinox_worker;

-- Places taken per number and calendar day of the workspace's time zone. Never lowered: a place is taken before the send and kept.
CREATE TABLE campaign_number_days (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  whatsapp_config_id uuid NOT NULL REFERENCES whatsapp_config(id) ON DELETE CASCADE,
  day date NOT NULL,
  taken integer NOT NULL DEFAULT 0 CHECK (taken >= 0),
  PRIMARY KEY (account_id, whatsapp_config_id, day)
);
ALTER TABLE campaign_number_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_number_days FORCE ROW LEVEL SECURITY;
REVOKE ALL ON campaign_number_days FROM PUBLIC;
CREATE POLICY tenant_read ON campaign_number_days FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON campaign_number_days FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON campaign_number_days TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON campaign_number_days TO bodhinox_worker;

-- waiting_until: a 'sending' campaign goes on by itself at this time. plan_month: the last calendar month (Asia/Kolkata) in which
-- the plan had room for its people, for a campaign made in an earlier month.
ALTER TABLE broadcasts ADD COLUMN waiting_until timestamptz, ADD COLUMN waiting_reason text, ADD COLUMN plan_month date;
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_waiting_reason_check
  CHECK (waiting_reason IS NULL OR waiting_reason IN ('daily_limit')) NOT VALID;
ALTER TABLE broadcasts DROP CONSTRAINT broadcasts_pause_reason_check; -- additive-exception: replaced at once below by a superset check (adds offer_ended, plan_limit)
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_pause_reason_check
  CHECK (pause_reason IS NULL OR pause_reason IN ('spam_limit', 'payment_issue', 'template_unavailable', 'token_invalid',
    'awaiting_template', 'template_changed', 'cost_cap', 'products_unavailable', 'max_price', 'offer_ended', 'plan_limit')) NOT VALID;
COMMIT;
