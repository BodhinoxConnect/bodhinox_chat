-- v1.3-a: instant email for urgent alerts. Two columns on the email queue, one settings row per workspace
-- (which urgent events skip the 30-minute digest; the cadence column is used from v1.3-d), and four events
-- that later batches emit. Read and written only while INSTANT_ALERT_EMAIL_ENABLED is on; no row means
-- every urgent event is instant.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE workspace_alert_settings (
  account_id uuid PRIMARY KEY DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  instant_events text[] NOT NULL DEFAULT ARRAY['number_quality','flow_failed','webhook_disabled','usage_limit',
      'ai_key_failing','sla_breach','handoff_unassigned']
    CHECK (cardinality(instant_events) <= 20 AND array_to_string(instant_events, '') ~ '^[a-z_]*$'),
  failure_summary text NOT NULL DEFAULT 'off' CHECK (failure_summary IN ('off','daily','weekly')),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE workspace_alert_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_alert_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON workspace_alert_settings FOR SELECT TO bodhinox_app, bodhinox_worker USING (account_id = app_account_id());
CREATE POLICY tenant_write ON workspace_alert_settings FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE ON workspace_alert_settings TO bodhinox_app;
GRANT SELECT ON workspace_alert_settings TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON workspace_alert_settings FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Supersets of the four checks in 20270213600000_notify_all_chats plus template_approved (v1.3-b),
-- ai_key_failing (v1.3-c), automation_summary (v1.3-d) and task_due (v1.3-h). Validated in
-- 20270214500100_alerts_foundation_validate.
-- Locked in the order createNotification uses them (preferences, notifications, email queue, push queue), so the two cannot deadlock.
ALTER TABLE notification_preferences DROP CONSTRAINT notification_preferences_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_preferences ADD CONSTRAINT notification_preferences_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update', 'flow_failed',
    'handoff_unassigned', 'incoming_call', 'missed_call',
    'new_message_any', 'new_lead',
    'template_approved', 'ai_key_failing', 'automation_summary', 'task_due')) NOT VALID;

ALTER TABLE notifications DROP CONSTRAINT notifications_type_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('conversation_assigned', 'whatsapp_number_health', 'payment_received',
    'assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'billing',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled',
    'low_stock', 'payment_exception', 'instagram_account_health', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'support_update', 'flow_failed',
    'handoff_unassigned', 'incoming_call', 'missed_call',
    'new_message_any', 'new_lead',
    'template_approved', 'ai_key_failing', 'automation_summary', 'task_due')) NOT VALID;

-- instant: the entry goes out at once, not in the digest. instant_sent_at: when it did (counted for the hourly cap).
ALTER TABLE notification_email_queue
  ADD COLUMN instant boolean NOT NULL DEFAULT false,
  ADD COLUMN instant_sent_at timestamptz;
ALTER TABLE notification_email_queue DROP CONSTRAINT notification_email_queue_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_email_queue ADD CONSTRAINT notification_email_queue_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update', 'flow_failed',
    'handoff_unassigned', 'incoming_call', 'missed_call',
    'new_message_any', 'new_lead',
    'template_approved', 'ai_key_failing', 'automation_summary', 'task_due')) NOT VALID;

ALTER TABLE notification_push_queue DROP CONSTRAINT notification_push_queue_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_push_queue ADD CONSTRAINT notification_push_queue_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update', 'flow_failed',
    'handoff_unassigned', 'incoming_call', 'missed_call',
    'new_message_any', 'new_lead',
    'template_approved', 'ai_key_failing', 'automation_summary', 'task_due')) NOT VALID;

COMMIT;
