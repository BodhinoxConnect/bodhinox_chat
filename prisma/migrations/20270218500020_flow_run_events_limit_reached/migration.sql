-- igp-b: flow_run_events 'limit_reached' (a reply skipped or waiting because of a limit; not an error). Superset of
-- 20261110101300_phase12_event_checks. NOT VALID here, validated in 20270218500100.
-- One table per file: holding locks on two busy tables in one transaction could deadlock with live traffic.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE flow_run_events DROP CONSTRAINT flow_run_events_event_type_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE flow_run_events ADD CONSTRAINT flow_run_events_event_type_check CHECK (event_type IN (
  'started','node_entered','message_sent','reply_received','fallback_fired','handoff','timeout','error','completed',
  'delay_scheduled','input_invalid','attribute_set',
  'api_request','flow_connected','agent_assigned',
  'form_sent','form_submitted',
  'payment_link_sent','payment_received','payment_expired','order_received',
  'ai_replied','ai_handoff',
  'conversion_queued','ad_click',
  'migrated','replayed',
  'limit_reached')) NOT VALID;

COMMIT;
