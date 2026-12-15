-- V1 batch A (nothing fails silently): failed flow runs hand the chat to the team with one holding
-- message, and owners/admins get a deduplicated alert when a flow or automation fails.
--
-- ai_workspace_settings.holding_message: the workspace's own holding message (sent once when the AI or
-- a flow cannot continue and the chat goes to the team). NULL = the standard message in the workspace
-- language. Inherits the table's policies (members read, admins write). Nullable, no backfill.
--
-- automation_failure_alerts: one counter row per workspace, failing flow/automation and clock hour, written
-- only by the worker (src/lib/notifications/failure-alerts.ts). The atomic upsert decides whether this is
-- the first failure of the hour (one alert) or a repeat (the alert's body shows the count). Ids and counts
-- only, no customer content. No app-role grant or policy. Goes with its workspace.
--
-- notification event/type 'flow_failed': supersets of 20270122000000_khaga_support's checks, NOT VALID,
-- validated in 20270202100100_nothing_fails_silently_validate.
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_workspace_settings ADD COLUMN holding_message text
  CHECK (holding_message IS NULL OR char_length(holding_message) BETWEEN 1 AND 300);

CREATE TABLE automation_failure_alerts (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  source_kind text NOT NULL CHECK (source_kind IN ('flow','automation')),
  source_id uuid NOT NULL,
  hour_start timestamptz NOT NULL,
  failures integer NOT NULL DEFAULT 1 CHECK (failures > 0),
  last_failed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, source_kind, source_id, hour_start)
);

ALTER TABLE automation_failure_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE automation_failure_alerts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON automation_failure_alerts FROM PUBLIC;
CREATE POLICY worker_write ON automation_failure_alerts FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT, UPDATE ON automation_failure_alerts TO bodhinox_worker;

-- ------------------------------------------------------------------ notification event 'flow_failed'
-- Supersets of 20270122000000_khaga_support (all four checks) plus 'flow_failed'.
ALTER TABLE notifications DROP CONSTRAINT notifications_type_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('conversation_assigned', 'whatsapp_number_health', 'payment_received',
    'assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'billing',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled',
    'low_stock', 'payment_exception', 'instagram_account_health', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'support_update', 'flow_failed')) NOT VALID;

ALTER TABLE notification_preferences DROP CONSTRAINT notification_preferences_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_preferences ADD CONSTRAINT notification_preferences_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update', 'flow_failed')) NOT VALID;

ALTER TABLE notification_email_queue DROP CONSTRAINT notification_email_queue_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_email_queue ADD CONSTRAINT notification_email_queue_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update', 'flow_failed')) NOT VALID;

ALTER TABLE notification_push_queue DROP CONSTRAINT notification_push_queue_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_push_queue ADD CONSTRAINT notification_push_queue_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update', 'flow_failed')) NOT VALID;
