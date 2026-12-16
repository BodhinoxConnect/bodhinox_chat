-- Review fixes for v1.3-b and v1.3-e (both behind switches that are off). Additive: two nullable columns.
-- broadcasts.awaiting_header_type: the template's header type when a campaign that waits for approval was set up
--   ('none' without a header); the release refuses the campaign when it changed (lib/broadcasts/awaiting-template).
-- workspace_alert_settings.spend_alert_prior_period: the month before spend_alert_notified_period's, once alerted.
--   On the first two days of a month the month before is checked too, so each needs its own mark.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts ADD COLUMN awaiting_header_type text;

ALTER TABLE workspace_alert_settings
  ADD COLUMN spend_alert_prior_period text
    CONSTRAINT workspace_alert_settings_spend_prior_period_check
    CHECK (spend_alert_prior_period IS NULL OR spend_alert_prior_period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');
GRANT UPDATE (spend_alert_prior_period) ON workspace_alert_settings TO bodhinox_worker;

COMMIT;
