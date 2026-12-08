-- P3 row 10 (Rules into Flows, the rest of the parity table): flows start on every inbound message
-- (message_received, the rule trigger new_message_received), on a tapped button or list row no run was
-- waiting for (button_reply, interactive_reply) and on a cron schedule with an audience (schedule,
-- time_based), behind AUTOMATION_RULES_INTO_FLOWS_ENABLED. message_received and schedule start event runs.
--
-- The check is a superset of 20270127100000_flow_rules_into_flows_triggers, so every existing row still
-- passes. It is re-added NOT VALID and validated by 20270127101000_flow_rules_into_flows_more_triggers_validate
-- under SHARE UPDATE EXCLUSIVE. flow_versions.trigger_type has no check. Additive.
SET LOCAL lock_timeout = '5s';

ALTER TABLE flows DROP CONSTRAINT IF EXISTS flows_trigger_type_check; -- additive-exception: re-added below as a superset (NOT VALID, validated in 20270127101000)
ALTER TABLE flows ADD CONSTRAINT flows_trigger_type_check
  CHECK (trigger_type IN ('keyword', 'first_inbound_message', 'manual', 'template_reply', 'order_received', 'ad_click',
    'default_reply', 'ig_comment', 'ig_story_reply', 'ig_story_mention', 'ig_live_comment', 'ig_ref', 'ig_share_to_story',
    'contact_created', 'tag_added', 'outside_hours',
    'order_created', 'order_paid', 'order_shipped', 'order_delivered', 'order_returned', 'payment_received',
    'form_submitted', 'deal_stage_changed', 'cart_abandoned',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'appointment_completed', 'appointment_no_show',
    'tag_removed', 'field_changed', 'conversation_assigned', 'contact_date',
    'message_received', 'button_reply', 'schedule')) NOT VALID;
