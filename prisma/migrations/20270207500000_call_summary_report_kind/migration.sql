-- v2.0-f (call reports): the downloadable/schedulable 'call_summary' report kind.
-- Supersets of 20261126000000_ads_report_kind; NOT VALID; validated in 20270207500100.
SET LOCAL lock_timeout = '5s';

ALTER TABLE report_runs DROP CONSTRAINT report_runs_kind_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE report_runs ADD CONSTRAINT report_runs_kind_check
  CHECK (kind IN ('campaign_daily','campaign_summary','member_campaigns','agent_performance',
    'product_summary','service_summary','commerce_daily','saved_report','ads_summary','call_summary')) NOT VALID;

ALTER TABLE report_schedules DROP CONSTRAINT report_schedules_kind_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE report_schedules ADD CONSTRAINT report_schedules_kind_check
  CHECK (kind IN ('campaign_daily','campaign_summary','member_campaigns','agent_performance',
    'product_summary','service_summary','commerce_daily','saved_report','ads_summary','call_summary')) NOT VALID;
