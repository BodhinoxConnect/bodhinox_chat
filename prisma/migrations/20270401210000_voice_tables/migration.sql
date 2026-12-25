-- ca1-a: voice data base of the AI calling module (VOICE_AGENT_ENABLED, default off). Eight new tables; nothing existing changes.
--
-- voice_settings: one row per workspace, written by admins. No row means voice is off. Voice cannot be on with recording until an
--   admin confirms that callers are told (consent CHECK).
-- voice_lines: a phone number the AI answers. Only the worker writes number, trunk and status; an admin changes label and agent
--   (column grant), so no workspace can claim another's number. The app role cannot read sip_trunk_id: SELECT is a column grant, so
--   a column added later must be granted to the app role by name. The live number and trunk keys cross workspaces on purpose.
-- voice_agent_profiles: how an AI agent sounds on a call, written by admins.
-- voice_calls: one AI call on any channel, written by the worker only. remote_phone is kept only while no contact carries the number.
--   No unique key holds contact_id: such a key would break crm_merge_contacts.
-- voice_call_turns: the only table with spoken words; a stored turn never changes. voice_call_events: what happened, deliberately
--   without a JSON column. voice_call_metrics: numbers per call.
-- voice_call_recordings: no audio and no object key (keys are built from ids). call_id is SET NULL on purpose: a cascade would leave
--   the audio in storage with nothing pointing at it; the hourly retention step removes the file, then the row.
--
-- crm_voice_line_for_inbound(number, trunk): the workspace of a dialled line, for the worker, before a tenant is known. Paused lines are
-- returned with their status. crm_accounts_for_voice_sweep(): workspaces with a call that is stuck.
-- The keys to ai_agents, contacts, conversations and whatsapp_calls follow in 20270401210100 to 20270401210400, one parent per file.
-- Deliberately no domain_outbox trigger and no realtime publication.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270401210000_voice_tables.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE voice_settings (
  account_id uuid PRIMARY KEY DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  recording_mode text NOT NULL DEFAULT 'on' CHECK (recording_mode IN ('off', 'on')),
  retention_days integer NOT NULL DEFAULT 90 CHECK (retention_days BETWEEN 7 AND 365),
  default_max_call_seconds integer NOT NULL DEFAULT 300 CHECK (default_max_call_seconds BETWEEN 60 AND 900),
  consent_confirmed_at timestamptz,
  consent_confirmed_by uuid,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT voice_settings_consent CHECK (NOT enabled OR recording_mode = 'off' OR consent_confirmed_at IS NOT NULL)
);
ALTER TABLE voice_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_settings FROM PUBLIC;
CREATE POLICY tenant_read ON voice_settings FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY admin_insert ON voice_settings FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_update ON voice_settings FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE ON voice_settings TO bodhinox_app;
GRANT SELECT ON voice_settings TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON voice_settings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE voice_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80 AND label = btrim(label)),
  phone_number text NOT NULL CHECK (phone_number ~ '^[1-9][0-9]{7,14}$'),
  provider text NOT NULL DEFAULT 'plivo' CHECK (provider IN ('plivo')),
  sip_trunk_id text CHECK (sip_trunk_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'paused')),
  agent_id uuid,
  created_by uuid,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  CHECK (status <> 'active' OR sip_trunk_id IS NOT NULL)
);
CREATE UNIQUE INDEX voice_lines_live_number_key ON voice_lines (phone_number) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX voice_lines_live_trunk_key ON voice_lines (sip_trunk_id) WHERE deleted_at IS NULL AND sip_trunk_id IS NOT NULL;
CREATE INDEX voice_lines_account_idx ON voice_lines (account_id, created_at) WHERE deleted_at IS NULL;
ALTER TABLE voice_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_lines FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_lines FROM PUBLIC;
CREATE POLICY tenant_read ON voice_lines FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY admin_update ON voice_lines FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_rows ON voice_lines FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- Every column except sip_trunk_id.
GRANT SELECT (id, account_id, label, phone_number, provider, status, agent_id, created_by, deleted_at, created_at, updated_at)
  ON voice_lines TO bodhinox_app;
GRANT UPDATE (label, agent_id) ON voice_lines TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON voice_lines TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON voice_lines
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE voice_agent_profiles (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  language text NOT NULL DEFAULT 'en-IN' CHECK (language ~ '^[a-z]{2,3}-[A-Z]{2}$'),
  switch_languages text[] NOT NULL DEFAULT '{}' CHECK (cardinality(switch_languages) <= 4),
  voice_name text CHECK (voice_name ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  speed numeric(3,2) NOT NULL DEFAULT 1.00 CHECK (speed BETWEEN 0.50 AND 2.00),
  formality text NOT NULL DEFAULT 'polite' CHECK (formality IN ('polite', 'formal', 'casual')),
  greeting text CHECK (char_length(greeting) BETWEEN 1 AND 300),
  max_call_seconds integer CHECK (max_call_seconds BETWEEN 60 AND 900),
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, agent_id)
);
ALTER TABLE voice_agent_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_agent_profiles FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_agent_profiles FROM PUBLIC;
CREATE POLICY tenant_read ON voice_agent_profiles FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY admin_write ON voice_agent_profiles FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE, DELETE ON voice_agent_profiles TO bodhinox_app;
GRANT SELECT ON voice_agent_profiles TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON voice_agent_profiles
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE voice_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('pstn', 'whatsapp', 'web_test')),
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  purpose text NOT NULL DEFAULT 'inbound' CHECK (purpose IN ('inbound', 'service', 'transactional', 'promotional')),
  status text NOT NULL CHECK (status IN ('ringing', 'dialing', 'in_progress', 'completed', 'missed', 'failed', 'unknown')),
  line_id uuid,
  agent_id uuid,
  contact_id uuid,
  conversation_id uuid,
  whatsapp_call_id uuid,
  remote_phone text CHECK (remote_phone ~ '^[0-9]{5,15}$'),
  livekit_call_id text NOT NULL CHECK (livekit_call_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  provider_call_id text CHECK (provider_call_id ~ '^[A-Za-z0-9_.:@-]{1,200}$'),
  engine text CHECK (engine ~ '^[a-z0-9_]{1,40}$'),
  language text CHECK (language ~ '^[a-z]{2,3}-[A-Z]{2}$'),
  max_call_seconds integer NOT NULL CHECK (max_call_seconds BETWEEN 60 AND 900),
  started_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  ended_at timestamptz,
  last_event_at timestamptz NOT NULL DEFAULT now(),
  duration_seconds integer CHECK (duration_seconds BETWEEN 0 AND 86400),
  provider_duration_seconds integer CHECK (provider_duration_seconds BETWEEN 0 AND 86400),
  provider_confirmed_at timestamptz,
  ended_by text CHECK (ended_by IN ('caller', 'agent', 'limit', 'staff', 'service', 'provider', 'sweep')),
  end_reason text CHECK (end_reason ~ '^[a-z_]{1,40}$'),
  started_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  CONSTRAINT voice_calls_livekit_call_key UNIQUE (account_id, livekit_call_id),
  CONSTRAINT voice_calls_line_fkey FOREIGN KEY (account_id, line_id)
    REFERENCES voice_lines (account_id, id) ON DELETE SET NULL (line_id),
  CONSTRAINT voice_calls_purpose_direction_check CHECK ((direction = 'inbound') = (purpose = 'inbound')),
  CONSTRAINT voice_calls_phone_check CHECK (contact_id IS NULL OR remote_phone IS NULL),
  CONSTRAINT voice_calls_whatsapp_check CHECK (whatsapp_call_id IS NULL OR channel = 'whatsapp'),
  CONSTRAINT voice_calls_ended_check CHECK ((status IN ('ringing', 'dialing', 'in_progress')) = (ended_at IS NULL)),
  CONSTRAINT voice_calls_answered_check CHECK (
    (status NOT IN ('in_progress', 'completed') OR answered_at IS NOT NULL)
    AND (status NOT IN ('ringing', 'dialing', 'missed') OR answered_at IS NULL)),
  CONSTRAINT voice_calls_order_check CHECK (
    (answered_at IS NULL OR answered_at >= started_at) AND (ended_at IS NULL OR ended_at >= COALESCE(answered_at, started_at)))
);
CREATE UNIQUE INDEX voice_calls_provider_call_key ON voice_calls (account_id, provider_call_id) WHERE provider_call_id IS NOT NULL;
CREATE INDEX voice_calls_account_started_idx ON voice_calls (account_id, started_at DESC);
CREATE INDEX voice_calls_contact_started_idx ON voice_calls (account_id, contact_id, started_at DESC) WHERE contact_id IS NOT NULL;
CREATE INDEX voice_calls_conversation_idx ON voice_calls (account_id, conversation_id) WHERE conversation_id IS NOT NULL;
CREATE UNIQUE INDEX voice_calls_whatsapp_call_key ON voice_calls (account_id, whatsapp_call_id) WHERE whatsapp_call_id IS NOT NULL;
CREATE INDEX voice_calls_remote_phone_idx ON voice_calls (account_id, remote_phone) WHERE remote_phone IS NOT NULL;
CREATE INDEX voice_calls_live_idx ON voice_calls (started_at) WHERE status IN ('ringing', 'dialing', 'in_progress');
ALTER TABLE voice_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_calls FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_calls FROM PUBLIC;
CREATE POLICY tenant_read ON voice_calls FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_rows ON voice_calls FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON voice_calls TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON voice_calls TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON voice_calls
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE voice_call_turns (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  call_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq BETWEEN 0 AND 4999),
  speaker text NOT NULL CHECK (speaker IN ('caller', 'agent')),
  content text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 4000),
  language text CHECK (language ~ '^[a-z]{2,3}-[A-Z]{2}$'),
  started_ms integer CHECK (started_ms BETWEEN 0 AND 86400000),
  ended_ms integer CHECK (ended_ms BETWEEN 0 AND 86400000),
  interrupted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, call_id, seq),
  FOREIGN KEY (account_id, call_id) REFERENCES voice_calls (account_id, id) ON DELETE CASCADE,
  CHECK (ended_ms IS NULL OR started_ms IS NULL OR ended_ms >= started_ms)
);
ALTER TABLE voice_call_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_call_turns FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_call_turns FROM PUBLIC;
CREATE POLICY tenant_read ON voice_call_turns FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_rows ON voice_call_turns FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON voice_call_turns TO bodhinox_app;
GRANT SELECT, INSERT, DELETE ON voice_call_turns TO bodhinox_worker;

CREATE TABLE voice_call_events (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  call_id uuid NOT NULL,
  event_key text NOT NULL CHECK (event_key ~ '^[A-Za-z0-9_.:-]{1,160}$'),
  kind text NOT NULL CHECK (kind ~ '^[a-z_]{1,40}$'),
  source text NOT NULL CHECK (source IN ('service', 'provider', 'app', 'sweep')),
  code text CHECK (code ~ '^[a-z0-9_]{1,60}$'),
  value_ms integer CHECK (value_ms BETWEEN 0 AND 86400000),
  applied boolean NOT NULL,
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, call_id, event_key),
  FOREIGN KEY (account_id, call_id) REFERENCES voice_calls (account_id, id) ON DELETE CASCADE
);
CREATE INDEX voice_call_events_call_time_idx ON voice_call_events (account_id, call_id, occurred_at);
ALTER TABLE voice_call_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_call_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_call_events FROM PUBLIC;
CREATE POLICY tenant_read ON voice_call_events FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_rows ON voice_call_events FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON voice_call_events TO bodhinox_app;
GRANT SELECT, INSERT, DELETE ON voice_call_events TO bodhinox_worker;

CREATE TABLE voice_call_metrics (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  call_id uuid NOT NULL,
  caller_turns integer NOT NULL DEFAULT 0 CHECK (caller_turns >= 0),
  agent_turns integer NOT NULL DEFAULT 0 CHECK (agent_turns >= 0),
  interruptions integer NOT NULL DEFAULT 0 CHECK (interruptions >= 0),
  first_reply_ms integer CHECK (first_reply_ms >= 0),
  reply_p50_ms integer CHECK (reply_p50_ms >= 0),
  reply_p95_ms integer CHECK (reply_p95_ms >= 0),
  stop_p90_ms integer CHECK (stop_p90_ms >= 0),
  stt_seconds integer CHECK (stt_seconds >= 0),
  tts_characters integer CHECK (tts_characters >= 0),
  llm_input_tokens integer CHECK (llm_input_tokens >= 0),
  llm_output_tokens integer CHECK (llm_output_tokens >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, call_id),
  FOREIGN KEY (account_id, call_id) REFERENCES voice_calls (account_id, id) ON DELETE CASCADE
);
ALTER TABLE voice_call_metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_call_metrics FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_call_metrics FROM PUBLIC;
CREATE POLICY tenant_read ON voice_call_metrics FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_rows ON voice_call_metrics FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON voice_call_metrics TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON voice_call_metrics TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON voice_call_metrics
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE voice_call_recordings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  call_id uuid,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed')),
  mime_type text NOT NULL CHECK (mime_type IN ('audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/wav')),
  byte_size bigint CHECK (byte_size BETWEEN 1 AND 67108864),
  duration_seconds integer CHECK (duration_seconds BETWEEN 0 AND 86400),
  upload_expires_at timestamptz NOT NULL,
  ready_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, call_id) REFERENCES voice_calls (account_id, id) ON DELETE SET NULL (call_id),
  CHECK ((status = 'ready') = (ready_at IS NOT NULL AND byte_size IS NOT NULL))
);
-- One recording per call.
CREATE UNIQUE INDEX voice_call_recordings_call_key ON voice_call_recordings (account_id, call_id) WHERE call_id IS NOT NULL;
CREATE INDEX voice_call_recordings_sweep_idx ON voice_call_recordings (account_id, created_at);
ALTER TABLE voice_call_recordings ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_call_recordings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_call_recordings FROM PUBLIC;
CREATE POLICY tenant_read ON voice_call_recordings FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_rows ON voice_call_recordings FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON voice_call_recordings TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON voice_call_recordings TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON voice_call_recordings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- The two functions below are SECURITY DEFINER and run as this migration's owner; FORCE RLS applies to the owner too, so it gets
-- read-only policies (skipped when the owner bypasses RLS anyway).
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY voice_line_lookup_owner ON voice_lines FOR SELECT TO %I USING (true)', current_user);
  END IF;
END $$;
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY voice_call_sweep_owner ON voice_calls FOR SELECT TO %I USING (true)', current_user);
  END IF;
END $$;

CREATE FUNCTION crm_voice_line_for_inbound(p_phone_number text, p_sip_trunk_id text)
RETURNS TABLE (account_id uuid, line_id uuid, line_status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT l.account_id, l.id, l.status FROM voice_lines l
  WHERE l.phone_number = p_phone_number AND l.sip_trunk_id = p_sip_trunk_id
    AND l.deleted_at IS NULL AND l.status IN ('active', 'paused')
$$;
REVOKE ALL ON FUNCTION crm_voice_line_for_inbound(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_voice_line_for_inbound(text, text) TO bodhinox_worker;

CREATE FUNCTION crm_accounts_for_voice_sweep() RETURNS TABLE (account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT DISTINCT c.account_id FROM voice_calls c
  WHERE (c.status = 'ringing' AND c.started_at < now() - interval '90 seconds')
     OR (c.status = 'dialing' AND c.started_at < now() - interval '180 seconds')
     OR (c.status = 'in_progress' AND c.answered_at < now() - make_interval(secs => c.max_call_seconds + 300))
$$;
REVOKE ALL ON FUNCTION crm_accounts_for_voice_sweep() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_accounts_for_voice_sweep() TO bodhinox_worker;

COMMIT;
