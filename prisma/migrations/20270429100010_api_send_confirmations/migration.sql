-- Backlog 290: api_send_confirmations, one row per message or campaign prepared through the public API. A new, empty table, so plain
-- indexes are fine. Nothing readable is stored: token_hash is the digest of a random value only the caller has, and binding and state
-- are digests made with that value (the request asked for, and the template, number and people it was shown with).
-- result holds the campaign's id and counts, so a repeat gets the first answer. Valid for 10 minutes, deleted after a day
-- (data.retention_sweep). Only the worker role reads or writes; the app role has no access.
-- api_key_id has no foreign key, like api_request_log.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE api_send_confirmations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  api_key_id uuid NOT NULL,
  kind text NOT NULL,
  token_hash text NOT NULL,
  binding text NOT NULL,
  state text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT api_send_confirmations_kind_check CHECK (kind IN ('message','conversation_message','campaign')),
  CONSTRAINT api_send_confirmations_hash_check CHECK (char_length(token_hash) = 64 AND char_length(binding) = 64 AND char_length(state) = 64),
  CONSTRAINT api_send_confirmations_result_check CHECK (result IS NULL OR used_at IS NOT NULL),
  CONSTRAINT api_send_confirmations_account_id_id_key UNIQUE (account_id, id),
  CONSTRAINT api_send_confirmations_account_id_token_hash_key UNIQUE (account_id, token_hash)
);
CREATE INDEX api_send_confirmations_expires_idx ON api_send_confirmations (account_id, expires_at);

ALTER TABLE api_send_confirmations ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_send_confirmations FORCE ROW LEVEL SECURITY;
CREATE POLICY worker_all ON api_send_confirmations FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
REVOKE ALL ON api_send_confirmations FROM PUBLIC, bodhinox_app, bodhinox_worker, bodhinox_auth;
GRANT SELECT, INSERT, UPDATE, DELETE ON api_send_confirmations TO bodhinox_worker;

COMMIT;
