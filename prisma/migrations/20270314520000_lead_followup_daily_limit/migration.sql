-- fix-n: the workspace's daily limit for automatic first replies to ad leads, and the mark that a reply took a place in
-- the day. Read and written only while AD_LEAD_FOLLOWUP_ENABLED is on. Additive; the new column has no default, so the
-- ALTER does not rewrite the table.
-- If this fails nothing is left behind: fix the cause, then prisma migrate resolve --rolled-back
-- 20270314520000_lead_followup_daily_limit and deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- No row: the default of 200 a day. Admins and owners write it through PUT /api/meta-ads/leads/followup.
CREATE TABLE meta_lead_followup_settings (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  daily_limit integer NOT NULL DEFAULT 200 CHECK (daily_limit BETWEEN 1 AND 5000),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE meta_lead_followup_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_lead_followup_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON meta_lead_followup_settings FROM PUBLIC;
CREATE POLICY tenant_read ON meta_lead_followup_settings FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON meta_lead_followup_settings FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE ON meta_lead_followup_settings TO bodhinox_app;
GRANT SELECT ON meta_lead_followup_settings TO bodhinox_worker;

-- Set once by the worker, in the transaction that counts the day, right before the send.
ALTER TABLE meta_lead_followups ADD COLUMN send_claimed_at timestamptz;

COMMIT;
