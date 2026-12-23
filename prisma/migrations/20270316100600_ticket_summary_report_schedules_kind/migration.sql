-- v2.2-e: the 'ticket_summary' report kind on report_schedules. Superset of 20270207500000_call_summary_report_kind (a message
-- log cannot be scheduled); NOT VALID; validated in 20270316100700.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE report_schedules DROP CONSTRAINT report_schedules_kind_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE report_schedules ADD CONSTRAINT report_schedules_kind_check
  CHECK (kind IN ('campaign_daily','campaign_summary','member_campaigns','agent_performance',
    'product_summary','service_summary','commerce_daily','saved_report','ads_summary','call_summary','ticket_summary')) NOT VALID;
COMMIT;
