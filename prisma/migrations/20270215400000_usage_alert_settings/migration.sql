-- v1.3-e: editable usage alert levels, chosen recipients and one monthly "estimated WhatsApp charges" alert per
-- workspace, on workspace_alert_settings (20270214500000_alerts_foundation). Every column is nullable: NULL means
-- the default. Read and written only while USAGE_ALERT_SETTINGS_ENABLED is on.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_alert_settings
  ADD COLUMN usage_thresholds smallint[],
  -- NULL: every owner and admin.
  ADD COLUMN usage_recipients uuid[],
  ADD COLUMN spend_alert_amount numeric(14,2),
  ADD COLUMN spend_alert_currency text,
  -- The month ('YYYY-MM', India time) the spend alert was last sent for.
  ADD COLUMN spend_alert_notified_period text;

-- Validated in 20270215400100_usage_alert_settings_validate.
ALTER TABLE workspace_alert_settings ADD CONSTRAINT workspace_alert_settings_usage_thresholds_check
  CHECK (usage_thresholds IS NULL OR (cardinality(usage_thresholds) BETWEEN 1 AND 4
    AND array_position(usage_thresholds, NULL) IS NULL AND 100 = ANY(usage_thresholds)
    AND 10 <= ALL(usage_thresholds) AND 100 >= ALL(usage_thresholds))) NOT VALID;
ALTER TABLE workspace_alert_settings ADD CONSTRAINT workspace_alert_settings_usage_recipients_check
  CHECK (usage_recipients IS NULL OR (cardinality(usage_recipients) BETWEEN 1 AND 20
    AND array_position(usage_recipients, NULL) IS NULL)) NOT VALID;
ALTER TABLE workspace_alert_settings ADD CONSTRAINT workspace_alert_settings_spend_alert_check
  CHECK ((spend_alert_amount IS NULL) = (spend_alert_currency IS NULL)
    AND (spend_alert_amount IS NULL OR (spend_alert_amount > 0 AND spend_alert_amount <= 100000000))
    AND (spend_alert_currency IS NULL OR spend_alert_currency ~ '^[A-Z]{3}$')) NOT VALID;
ALTER TABLE workspace_alert_settings ADD CONSTRAINT workspace_alert_settings_spend_period_check
  CHECK (spend_alert_notified_period IS NULL OR spend_alert_notified_period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$') NOT VALID;

-- The worker marks the month it told a workspace about, on that workspace's row, and nothing else.
CREATE POLICY worker_spend_mark ON workspace_alert_settings FOR UPDATE TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id()); -- additive-exception: one small settings row per workspace, the lock is held for an instant
GRANT UPDATE (spend_alert_notified_period) ON workspace_alert_settings TO bodhinox_worker;

-- Superset of the 80/100 check in 20270102000000_usage_alerts_announcements: the sweep fires at the chosen levels.
-- usage_notices keeps its own 80/100 check.
ALTER TABLE usage_alerts DROP CONSTRAINT usage_alerts_threshold_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE usage_alerts ADD CONSTRAINT usage_alerts_threshold_check CHECK (threshold BETWEEN 1 AND 100) NOT VALID;

COMMIT;
