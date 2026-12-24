-- v1.3-e: validates the checks added NOT VALID in 20270215400000_usage_alert_settings (reads the tables, writes do not wait).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_alert_settings VALIDATE CONSTRAINT workspace_alert_settings_usage_thresholds_check;
ALTER TABLE workspace_alert_settings VALIDATE CONSTRAINT workspace_alert_settings_usage_recipients_check;
ALTER TABLE workspace_alert_settings VALIDATE CONSTRAINT workspace_alert_settings_spend_alert_check;
ALTER TABLE workspace_alert_settings VALIDATE CONSTRAINT workspace_alert_settings_spend_period_check;
ALTER TABLE usage_alerts VALIDATE CONSTRAINT usage_alerts_threshold_check;

COMMIT;
