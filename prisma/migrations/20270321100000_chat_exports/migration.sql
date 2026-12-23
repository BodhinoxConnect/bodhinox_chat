-- v3.0-f: one row per prepared chat export (a file in private storage that its requester can download for 24 hours).
-- Ids, choices and counts only, no customer content. Written only while CHAT_EXPORT_V2_ENABLED is on. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE chat_exports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  -- No foreign key on purpose: one locked parent per migration, and every download checks the chat again.
  conversation_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  format text NOT NULL CHECK (format IN ('csv','xlsx','txt')),
  range_from date,
  range_to date,
  timezone text NOT NULL CHECK (char_length(timezone) BETWEEN 1 AND 64),
  include_media boolean NOT NULL DEFAULT false,
  email_requested boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','ready','failed','expired')),
  object_key text CHECK (object_key IS NULL OR object_key ~ '^[0-9a-f-]{36}/chat-exports/[0-9a-f-]{36}\.(csv|xlsx|txt|zip)$'),
  -- What the file holds: numbers masked, messages hidden from the team included.
  masked boolean,
  includes_hidden boolean,
  message_count integer CHECK (message_count >= 0),
  call_count integer CHECK (call_count >= 0),
  media_count integer CHECK (media_count >= 0),
  media_skipped integer CHECK (media_skipped >= 0),
  truncated boolean NOT NULL DEFAULT false,
  byte_size bigint CHECK (byte_size >= 0),
  -- A category, never a message.
  error text CHECK (error ~ '^[a-z][a-z0-9_]{1,63}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  expires_at timestamptz,
  UNIQUE (account_id, id),
  CHECK (range_from IS NULL OR range_to IS NULL OR range_from <= range_to),
  CHECK (status <> 'ready' OR (object_key IS NOT NULL AND expires_at IS NOT NULL AND masked IS NOT NULL AND includes_hidden IS NOT NULL))
);
CREATE INDEX chat_exports_member_idx ON chat_exports (account_id, requested_by, created_at DESC);
CREATE INDEX chat_exports_due_idx ON chat_exports (expires_at) WHERE status = 'ready';
-- A failed export that still names a file: its delete did not finish.
CREATE INDEX chat_exports_failed_file_idx ON chat_exports (finished_at) WHERE status = 'failed' AND object_key IS NOT NULL;
CREATE INDEX chat_exports_open_idx ON chat_exports (created_at) WHERE status IN ('queued','running');

ALTER TABLE chat_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_exports FORCE ROW LEVEL SECURITY;
REVOKE ALL ON chat_exports FROM PUBLIC;
-- A member sees and asks for their own exports only; the worker does everything else.
CREATE POLICY own_read ON chat_exports FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND requested_by = app_user_id());
CREATE POLICY own_request ON chat_exports FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('agent') AND requested_by = app_user_id()
    AND status = 'queued' AND object_key IS NULL AND error IS NULL AND finished_at IS NULL AND expires_at IS NULL);
CREATE POLICY worker_all ON chat_exports FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON chat_exports TO bodhinox_app;
GRANT INSERT (account_id, conversation_id, requested_by, format, range_from, range_to, timezone, include_media, email_requested)
  ON chat_exports TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON chat_exports TO bodhinox_worker;

-- The sweep lister below runs as this migration's owner, which FORCE RLS applies to as well.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY chat_exports_owner ON chat_exports FOR SELECT TO %I USING (true)', current_user);
END $$;

CREATE FUNCTION crm_accounts_with_chat_exports_due() RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT DISTINCT e.account_id FROM chat_exports e
  WHERE (e.status = 'ready' AND e.expires_at <= now())
     OR (e.status IN ('queued','running') AND e.created_at < now() - interval '2 hours')
     OR (e.status = 'failed' AND e.object_key IS NOT NULL AND e.finished_at < now() - interval '2 hours')
  LIMIT 1000
$$;
REVOKE ALL ON FUNCTION crm_accounts_with_chat_exports_due() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_accounts_with_chat_exports_due() TO bodhinox_worker;

COMMIT;
