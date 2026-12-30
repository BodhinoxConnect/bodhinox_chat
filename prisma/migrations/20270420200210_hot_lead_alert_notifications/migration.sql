-- v3.4-a: the alert 'hot_lead' ("A lead is hot") in notifications: the newest list (20270214500000_alerts_foundation) plus that event.
-- It also gets 'instagram_post_failed' of 20270419100100 (v3.3-d), which is released on its own: this file is the later one and must
-- not take that value away.
-- Validated in 20270420200300.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270420200210_hot_lead_alert_notifications.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE notifications DROP CONSTRAINT notifications_type_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('conversation_assigned', 'whatsapp_number_health', 'payment_received',
    'assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'billing',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled',
    'low_stock', 'payment_exception', 'instagram_account_health', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'support_update', 'flow_failed',
    'handoff_unassigned', 'incoming_call', 'missed_call',
    'new_message_any', 'new_lead',
    'template_approved', 'ai_key_failing', 'automation_summary', 'task_due',
    'instagram_post_failed', 'hot_lead')) NOT VALID;
COMMIT;
