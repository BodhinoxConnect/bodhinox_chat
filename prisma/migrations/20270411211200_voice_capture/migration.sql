-- ca2-a: what an AI call told us (VOICE_CAPTURE_ENABLED, default off). Two new tables and two settings per agent.
--
-- voice_call_summaries: one row per call, written once by the job voice.postcall. The row is also the mark "this call was read".
-- voice_captured_fields: one row per call and contact field, with its proof. proposed -> approved | rejected; written (by the job) and
--   approved -> undone. The contact is that of the call and is named nowhere else, so a merge moves the proposals with the call.
--   written_contact_id is where a value was really written: no key, so that a merge never moves it, and an undo after a merge is refused.
-- Both hold a caller's words: they go with the call (cascade), and the hourly retention step deletes them with the transcript.
-- Only the worker writes; the app checks who may see the call first (src/lib/voice/captures.ts).
-- voice_agent_profiles.capture_fields: what the agent's calls are searched for. capture_auto_write: off, staff approve every value.
-- Deliberately no domain_outbox trigger and no realtime publication.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411211200_voice_capture.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE voice_call_summaries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  call_id uuid NOT NULL,
  summary text NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 2000),
  outcome text NOT NULL CHECK (outcome IN ('interested', 'not_interested', 'answered', 'callback', 'booking', 'complaint', 'wrong_number', 'other')),
  sentiment text NOT NULL CHECK (sentiment IN ('positive', 'neutral', 'negative')),
  callback_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, call_id),
  FOREIGN KEY (account_id, call_id) REFERENCES voice_calls (account_id, id) ON DELETE CASCADE
);
ALTER TABLE voice_call_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_call_summaries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_call_summaries FROM PUBLIC;
CREATE POLICY tenant_read ON voice_call_summaries FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_rows ON voice_call_summaries FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON voice_call_summaries TO bodhinox_app;
GRANT SELECT, INSERT, DELETE ON voice_call_summaries TO bodhinox_worker;

CREATE TABLE voice_captured_fields (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  call_id uuid NOT NULL,
  -- Never the phone number.
  field text NOT NULL CHECK (field ~ '^(name|email|company|city|custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'),
  proposed_value text NOT NULL CHECK (char_length(proposed_value) BETWEEN 1 AND 1000),
  -- The contact's value when this one was heard; from a write on, the value it replaced.
  old_value text,
  confidence numeric(4,3) NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  turns integer[] NOT NULL CHECK (cardinality(turns) BETWEEN 1 AND 10),
  quote text NOT NULL CHECK (char_length(quote) BETWEEN 1 AND 500),
  state text NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed', 'written', 'approved', 'rejected', 'undone')),
  -- Why it waited for a person; NULL for a value the job wrote.
  reason text CHECK (reason IN ('auto_off', 'different', 'low_confidence', 'not_read_back', 'no_contact')),
  written_contact_id uuid,
  -- NULL with a decided_at: the job wrote it.
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  CONSTRAINT voice_captured_fields_call_field_key UNIQUE (account_id, call_id, field),
  FOREIGN KEY (account_id, call_id) REFERENCES voice_calls (account_id, id) ON DELETE CASCADE,
  CHECK ((state = 'proposed') = (decided_at IS NULL))
);
CREATE INDEX voice_captured_fields_waiting_idx ON voice_captured_fields (account_id, created_at DESC) WHERE state = 'proposed';
ALTER TABLE voice_captured_fields ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_captured_fields FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_captured_fields FROM PUBLIC;
CREATE POLICY tenant_read ON voice_captured_fields FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_rows ON voice_captured_fields FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON voice_captured_fields TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON voice_captured_fields TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON voice_captured_fields
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE voice_agent_profiles
  ADD COLUMN capture_fields text[] NOT NULL DEFAULT '{}',
  ADD COLUMN capture_auto_write boolean NOT NULL DEFAULT false;
ALTER TABLE voice_agent_profiles ADD CONSTRAINT voice_agent_profiles_capture_fields_check
  CHECK (cardinality(capture_fields) <= 20) NOT VALID; -- validated in 20270411211300
COMMIT;
