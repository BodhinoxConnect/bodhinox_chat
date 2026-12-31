-- v3.4-a: the alert 'hot_lead' ("A lead is hot") in notification_push_queue: the newest list (20270413220300_assignment_alert_push_queue) plus that event.
-- Validated in 20270420200300.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270420200230_hot_lead_alert_push_queue.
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
    'conversation_assigned',
    'hot_lead')) NOT VALID;
COMMIT;
