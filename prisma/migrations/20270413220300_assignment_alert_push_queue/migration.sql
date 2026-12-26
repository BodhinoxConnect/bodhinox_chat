-- A03 (236): the event of 20270413220100 for the push queue, validated in 20270413220700, and how many chats one alert is
-- about ("12 chats were assigned to you"): a number only, no text. NULL: one chat, or another kind of alert. No table rewrite.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413220300_assignment_alert_push_queue, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE notification_push_queue DROP CONSTRAINT notification_push_queue_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_push_queue ADD CONSTRAINT notification_push_queue_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update', 'flow_failed',
    'handoff_unassigned', 'incoming_call', 'missed_call',
    'new_message_any', 'new_lead',
    'template_approved', 'ai_key_failing', 'automation_summary', 'task_due',
    'conversation_assigned')) NOT VALID;
ALTER TABLE notification_push_queue ADD COLUMN chat_count integer;
COMMIT;
