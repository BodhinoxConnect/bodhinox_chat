-- v1.1-d (alert when the AI hands over and nobody is assigned): when pauseConversationForStaff hands a
-- chat to the team and nobody ends up assigned, owners, admins and agents who may see the chat's channel
-- get a 'handoff_unassigned' notification (in-app on, push on by default, email off), and one reminder
-- after handoff_reminder_minutes if the chat is still unassigned and unanswered
-- (src/lib/inbox/handoff-reminder.ts, job 'inbox.handoff_reminder').
--
-- workspace_inbox_settings.handoff_reminder_minutes: minutes before that one reminder; 0 = off. NOT NULL
-- DEFAULT 15 (a constant default: no table rewrite). Inherits the table's policies (members read, admins
-- write; the worker already has SELECT). Check added NOT VALID, validated in 20270203100100.
--
-- notification event/type 'handoff_unassigned': supersets of 20270202100000_nothing_fails_silently's
-- checks, NOT VALID, validated in 20270203100100_handoff_unassigned_validate.
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_inbox_settings ADD COLUMN handoff_reminder_minutes integer NOT NULL DEFAULT 15;
ALTER TABLE workspace_inbox_settings ADD CONSTRAINT workspace_inbox_settings_handoff_reminder_check
  CHECK (handoff_reminder_minutes BETWEEN 0 AND 1440) NOT VALID;

-- ------------------------------------------------------------------ notification event 'handoff_unassigned'
-- Supersets of 20270202100000_nothing_fails_silently (all four checks) plus 'handoff_unassigned'.
ALTER TABLE notifications DROP CONSTRAINT notifications_type_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('conversation_assigned', 'whatsapp_number_health', 'payment_received',
    'assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'billing',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled',
    'low_stock', 'payment_exception', 'instagram_account_health', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'support_update', 'flow_failed',
    'handoff_unassigned')) NOT VALID;

ALTER TABLE notification_preferences DROP CONSTRAINT notification_preferences_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_preferences ADD CONSTRAINT notification_preferences_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update', 'flow_failed',
    'handoff_unassigned')) NOT VALID;

ALTER TABLE notification_email_queue DROP CONSTRAINT notification_email_queue_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_email_queue ADD CONSTRAINT notification_email_queue_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update', 'flow_failed',
    'handoff_unassigned')) NOT VALID;

ALTER TABLE notification_push_queue DROP CONSTRAINT notification_push_queue_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_push_queue ADD CONSTRAINT notification_push_queue_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update', 'flow_failed',
    'handoff_unassigned')) NOT VALID;
