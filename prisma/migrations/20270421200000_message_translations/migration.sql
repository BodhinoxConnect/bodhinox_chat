-- v3.4-c (automatic translation of incoming messages): message_translations, at most one translation per customer message, in the
-- team language of the moment it came. The row is inserted 'pending' together with its job; the job fills it in. The text is
-- customer content: forced RLS, read by the app role only, written by the worker role only, and deleted with its message (next migration).
-- Deliberately no conversation_id (the chat is joined through messages, so merges stay correct), no domain_outbox trigger
-- and no realtime publication.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE message_translations (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  message_id uuid NOT NULL,
  language text NOT NULL CHECK (language ~ '^[a-z]{2,3}$'),
  -- same: the message was in the team language already.
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'same', 'failed')),
  text text CHECK (text IS NULL OR char_length(text) BETWEEN 1 AND 8000),
  error_code text CHECK (error_code IS NULL OR error_code ~ '^[a-z_]{1,40}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, message_id),
  CONSTRAINT message_translations_ready_text CHECK ((status = 'ready') = (text IS NOT NULL))
);
-- The daily limit counts what was finished today.
CREATE INDEX message_translations_finished_idx ON message_translations (account_id, updated_at);

ALTER TABLE message_translations ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_translations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON message_translations FROM PUBLIC;
CREATE POLICY tenant_read ON message_translations FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_rows ON message_translations FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON message_translations TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON message_translations TO bodhinox_worker;
COMMIT;
