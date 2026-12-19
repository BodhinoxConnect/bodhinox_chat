-- v2.4-b (wave 27): flows start when someone shares a post or reel into an Instagram DM (ig_shared_post),
-- behind IG_SHARE_TRIGGER_ENABLED. Any shared post only (master plan 10.1).
--
-- The check is a superset of 20270127100900_flow_rules_into_flows_more_triggers, so every existing row still
-- passes. It is re-added NOT VALID and validated by 20270305100100_flow_ig_shared_post_trigger_validate
-- under SHARE UPDATE EXCLUSIVE. flow_versions.trigger_type has no check. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE flows DROP CONSTRAINT IF EXISTS flows_trigger_type_check; -- additive-exception: re-added below as a superset (NOT VALID, validated in 20270305100100)
ALTER TABLE flows ADD CONSTRAINT flows_trigger_type_check
  CHECK (trigger_type IN ('keyword', 'first_inbound_message', 'manual', 'template_reply', 'order_received', 'ad_click',
    'default_reply', 'ig_comment', 'ig_story_reply', 'ig_story_mention', 'ig_live_comment', 'ig_ref', 'ig_share_to_story',
    'contact_created', 'tag_added', 'outside_hours',
    'order_created', 'order_paid', 'order_shipped', 'order_delivered', 'order_returned', 'payment_received',
    'form_submitted', 'deal_stage_changed', 'cart_abandoned',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'appointment_completed', 'appointment_no_show',
    'tag_removed', 'field_changed', 'conversation_assigned', 'contact_date',
    'message_received', 'button_reply', 'schedule',
    'ig_shared_post')) NOT VALID;
COMMIT;
