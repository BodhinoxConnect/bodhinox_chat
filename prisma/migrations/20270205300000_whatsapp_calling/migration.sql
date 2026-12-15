-- v2.0-a (calling foundation): WhatsApp Business Calling API, receiving side.
--
-- whatsapp_call_settings: one row per number. calling_enabled is the last state Meta confirmed;
-- desired_enabled + sync_state make the Meta settings call an outbound intent ('dispatching' is
-- committed before the call; an unclear result is left 'uncertain' for the admin's Check, never
-- re-sent automatically). Admins write through the app role; the worker only reads.
--
-- whatsapp_calls: one row per Meta call id, written only by the worker (the `calls` webhook and the
-- ringing sweep). sdp_offer/sdp_answer are WebRTC session descriptions: kept only while a call is
-- live (a CHECK forbids them on an ended call), never readable by the app role (column grant), and
-- deliberately no domain_outbox trigger (the generic one would copy SDP into the event stream).
-- Call rows are the contact's personal data and go with the contact and the workspace.
--
-- crm_accounts_for_call_sweep(): workspaces with a call ringing for more than 90 seconds or accepted for
-- more than 4 hours (its end never arrived), for the worker's one-minute sweep.
-- Notification checks gain 'incoming_call' and 'missed_call' (supersets of
-- 20270202100000_nothing_fails_silently and 20270205100000_handoff_unassigned, which keeps
-- 'handoff_unassigned'; NOT VALID; validated in 20270205300100).
SET LOCAL lock_timeout = '5s';

CREATE TABLE whatsapp_call_settings (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  whatsapp_config_id uuid NOT NULL,
  calling_enabled boolean NOT NULL DEFAULT false,
  desired_enabled boolean,
  sync_state text NOT NULL DEFAULT 'idle' CHECK (sync_state IN ('idle', 'dispatching', 'applied', 'failed', 'uncertain')),
  sync_started_at timestamptz,
  meta_status text CHECK (meta_status IS NULL OR meta_status IN ('ENABLED', 'DISABLED')),
  last_error_code integer,
  last_synced_at timestamptz,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, whatsapp_config_id),
  FOREIGN KEY (account_id, whatsapp_config_id) REFERENCES whatsapp_config(account_id, id) ON DELETE CASCADE
);

ALTER TABLE whatsapp_call_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_call_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_call_settings FROM PUBLIC;
CREATE POLICY tenant_read ON whatsapp_call_settings FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY admin_insert ON whatsapp_call_settings FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_update ON whatsapp_call_settings FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_read ON whatsapp_call_settings FOR SELECT TO bodhinox_worker
  USING (account_id = app_account_id());
GRANT SELECT, INSERT, UPDATE ON whatsapp_call_settings TO bodhinox_app;
GRANT SELECT ON whatsapp_call_settings TO bodhinox_worker;

CREATE TABLE whatsapp_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  whatsapp_config_id uuid NOT NULL,
  meta_call_id text NOT NULL CHECK (char_length(meta_call_id) BETWEEN 1 AND 200),
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  status text NOT NULL CHECK (status IN ('ringing', 'accepted', 'completed', 'missed', 'rejected', 'failed', 'dialing', 'unknown')),
  contact_id uuid,
  conversation_id uuid,
  answered_by uuid,
  started_at timestamptz NOT NULL,
  accepted_at timestamptz,
  ended_at timestamptz,
  duration_seconds integer CHECK (duration_seconds IS NULL OR duration_seconds BETWEEN 0 AND 86400),
  meta_status text CHECK (meta_status IS NULL OR meta_status IN ('COMPLETED', 'FAILED')),
  error_code integer,
  ended_by text CHECK (ended_by IS NULL OR ended_by IN ('webhook', 'sweep')),
  sdp_offer text CHECK (sdp_offer IS NULL OR char_length(sdp_offer) <= 20000),
  sdp_answer text CHECK (sdp_answer IS NULL OR char_length(sdp_answer) <= 20000),
  last_event_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, meta_call_id),
  FOREIGN KEY (account_id, whatsapp_config_id) REFERENCES whatsapp_config(account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, contact_id) REFERENCES contacts(account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, conversation_id) REFERENCES conversations(account_id, id) ON DELETE SET NULL (conversation_id),
  -- SDP can never outlive the call.
  CONSTRAINT whatsapp_calls_sdp_live_only CHECK (status IN ('ringing', 'accepted', 'dialing') OR (sdp_offer IS NULL AND sdp_answer IS NULL))
);

CREATE INDEX whatsapp_calls_account_started_idx ON whatsapp_calls (account_id, started_at DESC);
CREATE INDEX whatsapp_calls_number_started_idx ON whatsapp_calls (account_id, whatsapp_config_id, started_at DESC);
CREATE INDEX whatsapp_calls_contact_started_idx ON whatsapp_calls (account_id, contact_id, started_at DESC) WHERE contact_id IS NOT NULL;
CREATE INDEX whatsapp_calls_live_idx ON whatsapp_calls (started_at) WHERE status IN ('ringing', 'accepted');

ALTER TABLE whatsapp_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_calls FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_calls FROM PUBLIC;
CREATE POLICY tenant_read ON whatsapp_calls FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_rows ON whatsapp_calls FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- Every column except the SDP pair: the app role can never read a session description.
GRANT SELECT (id, account_id, whatsapp_config_id, meta_call_id, direction, status, contact_id, conversation_id,
  answered_by, started_at, accepted_at, ended_at, duration_seconds, meta_status, error_code, ended_by,
  last_event_at, created_at, updated_at) ON whatsapp_calls TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON whatsapp_calls TO bodhinox_worker;

-- The sweep lister below is SECURITY DEFINER and runs as this migration's owner; FORCE RLS applies to the
-- owner too, so it gets a read-only policy (skipped when the owner bypasses RLS anyway).
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY call_sweep_owner ON whatsapp_calls FOR SELECT TO %I USING (true)', current_user);
  END IF;
END $$;

CREATE FUNCTION crm_accounts_for_call_sweep() RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT DISTINCT c.account_id FROM whatsapp_calls c
  WHERE (c.status = 'ringing' AND c.started_at < now() - interval '90 seconds')
     OR (c.status = 'accepted' AND COALESCE(c.accepted_at, c.started_at) < now() - interval '4 hours')
$$;
REVOKE ALL ON FUNCTION crm_accounts_for_call_sweep() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_accounts_for_call_sweep() TO bodhinox_worker;

-- ------------------------------------------------------------------ notification events 'incoming_call', 'missed_call'
-- Supersets of 20270202100000_nothing_fails_silently and 20270205100000_handoff_unassigned (all four
-- checks, 'handoff_unassigned' kept) plus the two calling events.
ALTER TABLE notifications DROP CONSTRAINT notifications_type_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('conversation_assigned', 'whatsapp_number_health', 'payment_received',
    'assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'billing',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled',
    'low_stock', 'payment_exception', 'instagram_account_health', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'support_update', 'flow_failed',
    'handoff_unassigned', 'incoming_call', 'missed_call')) NOT VALID;

ALTER TABLE notification_preferences DROP CONSTRAINT notification_preferences_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_preferences ADD CONSTRAINT notification_preferences_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update', 'flow_failed',
    'handoff_unassigned', 'incoming_call', 'missed_call')) NOT VALID;

ALTER TABLE notification_email_queue DROP CONSTRAINT notification_email_queue_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_email_queue ADD CONSTRAINT notification_email_queue_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update', 'flow_failed',
    'handoff_unassigned', 'incoming_call', 'missed_call')) NOT VALID;

ALTER TABLE notification_push_queue DROP CONSTRAINT notification_push_queue_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_push_queue ADD CONSTRAINT notification_push_queue_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update', 'flow_failed',
    'handoff_unassigned', 'incoming_call', 'missed_call')) NOT VALID;
