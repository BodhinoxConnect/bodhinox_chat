-- v2.0-e2 (call transcripts): what was said in a recorded WhatsApp call, one row per recording. The row is inserted
-- 'pending' together with its job; the job fills it in. The text is customer content: forced RLS, read by the app role
-- only, written by the worker role only. It goes with its recording (retention, an admin's delete), and at once with its
-- call (a contact erased), while the recording only loses its call_id then and waits for the hourly sweep (the two keys are in 20270224500020 and 20270224500030).
-- Deliberately no domain_outbox trigger and no realtime publication.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE whatsapp_call_transcripts (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  recording_id uuid NOT NULL,
  call_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'empty', 'failed')),
  text text CHECK (text IS NULL OR char_length(text) BETWEEN 1 AND 60000),
  language text CHECK (language IS NULL OR language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$'),
  error_code text CHECK (error_code IS NULL OR error_code ~ '^[a-z_]{1,40}$'),
  provider text CHECK (provider IS NULL OR char_length(provider) <= 40),
  model text CHECK (model IS NULL OR char_length(model) <= 200),
  duration_seconds integer CHECK (duration_seconds IS NULL OR duration_seconds BETWEEN 0 AND 86400),
  -- Who pressed Transcribe (audit only); NULL = queued when the recording was ready.
  requested_by uuid,
  requests smallint NOT NULL DEFAULT 1 CHECK (requests BETWEEN 1 AND 5),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, recording_id),
  CONSTRAINT whatsapp_call_transcripts_ready_text CHECK ((status = 'ready') = (text IS NOT NULL))
);
CREATE INDEX whatsapp_call_transcripts_call_idx ON whatsapp_call_transcripts (account_id, call_id);

ALTER TABLE whatsapp_call_transcripts ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_call_transcripts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_call_transcripts FROM PUBLIC;
CREATE POLICY tenant_read ON whatsapp_call_transcripts FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_rows ON whatsapp_call_transcripts FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON whatsapp_call_transcripts TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON whatsapp_call_transcripts TO bodhinox_worker;

-- The webhook event call.transcript_ready (src/lib/events/types.ts, CALL_EVENT_TYPES): ids and the length, never the text.
CREATE FUNCTION domain_events_call_transcripts() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE v_contact uuid;
BEGIN
  SELECT c.contact_id INTO v_contact FROM whatsapp_calls c WHERE c.account_id = NEW.account_id AND c.id = NEW.call_id;
  PERFORM emit_domain_event(NEW.account_id, 'call.transcript_ready', 'call', NEW.call_id, v_contact,
    jsonb_build_object('call_id', NEW.call_id, 'recording_id', NEW.recording_id, 'duration_seconds', NEW.duration_seconds, 'language', NEW.language),
    'call-transcript:' || NEW.recording_id || ':ready');
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION domain_events_call_transcripts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION domain_events_call_transcripts() TO bodhinox_app,bodhinox_worker;
CREATE TRIGGER whatsapp_call_transcripts_domain_events AFTER UPDATE OF status ON whatsapp_call_transcripts
  FOR EACH ROW WHEN (NEW.status = 'ready' AND OLD.status IS DISTINCT FROM 'ready')
  EXECUTE FUNCTION domain_events_call_transcripts(); -- additive-exception: event-feed trigger on a new table; writes an event and a job, never blocks or rewrites rows
COMMIT;
