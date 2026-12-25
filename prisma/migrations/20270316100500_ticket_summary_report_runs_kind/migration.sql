-- v2.2-e: the 'ticket_summary' report kind on report_runs. Superset of 20270217500000_message_log_report_kind; NOT VALID;
-- validated in 20270316100700.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE report_runs DROP CONSTRAINT report_runs_kind_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE report_runs ADD CONSTRAINT report_runs_kind_check
  CHECK (kind IN ('campaign_daily','campaign_summary','member_campaigns','agent_performance',
    'product_summary','service_summary','commerce_daily','saved_report','ads_summary','call_summary','message_log','ticket_summary')) NOT VALID;
COMMIT;
