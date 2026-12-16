-- v2.0-e (call recording): recordings of WhatsApp calls, made by the answering member's browser.
--
-- whatsapp_call_recording_settings: one row per workspace, written by admins through the app role. Recording
-- cannot leave 'off' without the admin's confirmation that customers are told (consent CHECK).
--
-- whatsapp_call_recordings: one row per recorded call, written only by the worker role. It carries no audio, text
-- or phone number; object keys are derived from the ids. The audio is customer content in private object storage
-- (src/lib/storage/policy.ts, callRecordingKey). call_id is SET NULL on purpose: deleting a contact removes its
-- calls, and a cascade here would orphan the audio; the hourly sweep removes a row without a call with its objects.
-- Deliberately no domain_outbox trigger and no realtime publication.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE whatsapp_call_recording_settings (
  account_id uuid PRIMARY KEY DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  mode text NOT NULL DEFAULT 'off' CHECK (mode IN ('off', 'all', 'ask')),
  retention_days integer NOT NULL DEFAULT 90 CHECK (retention_days BETWEEN 7 AND 365),
  consent_confirmed_at timestamptz,
  consent_confirmed_by uuid,
  notice_enabled boolean NOT NULL DEFAULT false,
  notice_text text CHECK (notice_text IS NULL OR char_length(notice_text) BETWEEN 1 AND 500),
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_call_recording_settings_consent CHECK (mode = 'off' OR consent_confirmed_at IS NOT NULL),
  CONSTRAINT whatsapp_call_recording_settings_notice CHECK (NOT notice_enabled OR notice_text IS NOT NULL)
);

ALTER TABLE whatsapp_call_recording_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_call_recording_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_call_recording_settings FROM PUBLIC;
CREATE POLICY tenant_read ON whatsapp_call_recording_settings FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY admin_insert ON whatsapp_call_recording_settings FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_update ON whatsapp_call_recording_settings FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_read ON whatsapp_call_recording_settings FOR SELECT TO bodhinox_worker
  USING (account_id = app_account_id());
GRANT SELECT, INSERT, UPDATE ON whatsapp_call_recording_settings TO bodhinox_app;
GRANT SELECT ON whatsapp_call_recording_settings TO bodhinox_worker;

CREATE TABLE whatsapp_call_recordings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  call_id uuid,
  recorded_by uuid NOT NULL,
  status text NOT NULL DEFAULT 'recording' CHECK (status IN ('recording', 'processing', 'ready', 'failed')),
  mime_type text NOT NULL CHECK (mime_type IN ('audio/webm', 'audio/mp4')),
  next_chunk integer NOT NULL DEFAULT 0 CHECK (next_chunk BETWEEN 0 AND 1500),
  byte_size bigint NOT NULL DEFAULT 0 CHECK (byte_size BETWEEN 0 AND 33554432),
  partial boolean NOT NULL DEFAULT false,
  duration_seconds integer CHECK (duration_seconds IS NULL OR duration_seconds BETWEEN 0 AND 86400),
  notice_state text NOT NULL DEFAULT 'none' CHECK (notice_state IN ('none', 'queued', 'sent', 'skipped', 'failed', 'uncertain')),
  chunks_purged_at timestamptz,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, call_id) REFERENCES whatsapp_calls(account_id, id) ON DELETE SET NULL (call_id)
);

-- One recording per call.
CREATE UNIQUE INDEX whatsapp_call_recordings_call_key ON whatsapp_call_recordings (account_id, call_id) WHERE call_id IS NOT NULL;
CREATE INDEX whatsapp_call_recordings_sweep_idx ON whatsapp_call_recordings (account_id, status, started_at);

ALTER TABLE whatsapp_call_recordings ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_call_recordings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_call_recordings FROM PUBLIC;
CREATE POLICY tenant_read ON whatsapp_call_recordings FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_rows ON whatsapp_call_recordings FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON whatsapp_call_recordings TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON whatsapp_call_recordings TO bodhinox_worker;
COMMIT;
