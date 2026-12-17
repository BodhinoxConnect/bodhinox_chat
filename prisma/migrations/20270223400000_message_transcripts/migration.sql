-- v1.5-a (voice notes become text): message_transcripts, one row per customer voice note that was asked to be written out.
-- The row is inserted 'pending' together with its job; the job fills it in. The text is customer content: forced RLS,
-- read by the app role only, written by the worker role only, and deleted with its message (next migration).
-- Deliberately no conversation_id (the chat is joined through messages, so merges stay correct), no domain_outbox trigger
-- and no realtime publication.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE message_transcripts (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  message_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'empty', 'failed')),
  text text CHECK (text IS NULL OR char_length(text) BETWEEN 1 AND 20000),
  language text CHECK (language IS NULL OR language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$'),
  error_code text CHECK (error_code IS NULL OR error_code ~ '^[a-z_]{1,40}$'),
  provider text CHECK (provider IS NULL OR char_length(provider) <= 40),
  model text CHECK (model IS NULL OR char_length(model) <= 200),
  duration_seconds integer CHECK (duration_seconds IS NULL OR duration_seconds BETWEEN 0 AND 36000),
  -- Who pressed Transcribe (audit only); NULL = queued when the message arrived.
  requested_by uuid,
  requests smallint NOT NULL DEFAULT 1 CHECK (requests BETWEEN 1 AND 5),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, message_id),
  CONSTRAINT message_transcripts_ready_text CHECK ((status = 'ready') = (text IS NOT NULL))
);

-- Inbox search; queries must use exactly this expression (transcriptSearchVector in src/lib/inbox/message-search.ts).
CREATE INDEX message_transcripts_search_idx ON message_transcripts
  USING gin (to_tsvector('simple'::regconfig, COALESCE(text, '')));

ALTER TABLE message_transcripts ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_transcripts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON message_transcripts FROM PUBLIC;
CREATE POLICY tenant_read ON message_transcripts FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_rows ON message_transcripts FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON message_transcripts TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON message_transcripts TO bodhinox_worker;
COMMIT;
