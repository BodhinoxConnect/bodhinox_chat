-- A03 (236), acts only while INBOX_TEAM_TOOLS_ENABLED is on: a member can choose email and push for "a chat was assigned to
-- you" (conversation_assigned). The check of 20270214500000_alerts_foundation plus that event, validated in 20270413220500.
-- notifications.type has the value since the first migration.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413220100_assignment_alert_preferences, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE notification_preferences DROP CONSTRAINT notification_preferences_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_preferences ADD CONSTRAINT notification_preferences_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update', 'flow_failed',
    'handoff_unassigned', 'incoming_call', 'missed_call',
    'new_message_any', 'new_lead',
    'template_approved', 'ai_key_failing', 'automation_summary', 'task_due',
    'conversation_assigned')) NOT VALID;
COMMIT;
