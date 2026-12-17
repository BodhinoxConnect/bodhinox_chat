-- v1.3-n (message log): the 'message_log' export kind. Superset of 20270207500000_call_summary_report_kind;
-- NOT VALID; validated in 20270217500100. report_schedules is untouched: this kind cannot be scheduled.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE report_runs DROP CONSTRAINT report_runs_kind_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE report_runs ADD CONSTRAINT report_runs_kind_check
  CHECK (kind IN ('campaign_daily','campaign_summary','member_campaigns','agent_performance',
    'product_summary','service_summary','commerce_daily','saved_report','ads_summary','call_summary','message_log')) NOT VALID;
-- An export keeps its file 7 days, not the table default of 30: the request sets its own expiry.
GRANT INSERT (expires_at) ON report_runs TO bodhinox_app;
COMMIT;
