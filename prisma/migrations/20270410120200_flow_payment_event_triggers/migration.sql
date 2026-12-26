-- Backlog 348: flows start on "Payment failed" (payment_failed) and "Refund completed" (refund_completed), behind
-- PAYMENT_EVENT_TRIGGERS_ENABLED.
--
-- The check is a superset of 20270305100000_flow_ig_shared_post_trigger, so every existing row still passes. It is re-added
-- NOT VALID and validated by 20270410120300_flow_payment_event_triggers_validate under SHARE UPDATE EXCLUSIVE.
-- automations.trigger_type and flow_versions.trigger_type have no check. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE flows DROP CONSTRAINT IF EXISTS flows_trigger_type_check; -- additive-exception: re-added below as a superset (NOT VALID, validated in 20270410120300)
ALTER TABLE flows ADD CONSTRAINT flows_trigger_type_check
  CHECK (trigger_type IN ('keyword', 'first_inbound_message', 'manual', 'template_reply', 'order_received', 'ad_click',
    'default_reply', 'ig_comment', 'ig_story_reply', 'ig_story_mention', 'ig_live_comment', 'ig_ref', 'ig_share_to_story',
    'contact_created', 'tag_added', 'outside_hours',
    'order_created', 'order_paid', 'order_shipped', 'order_delivered', 'order_returned', 'payment_received',
    'form_submitted', 'deal_stage_changed', 'cart_abandoned',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'appointment_completed', 'appointment_no_show',
    'tag_removed', 'field_changed', 'conversation_assigned', 'contact_date',
    'message_received', 'button_reply', 'schedule',
    'ig_shared_post',
    'payment_failed', 'refund_completed')) NOT VALID;
COMMIT;
