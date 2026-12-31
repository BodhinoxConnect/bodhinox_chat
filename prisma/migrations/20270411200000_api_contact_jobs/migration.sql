-- v3.2-e: api_contact_jobs, one row per bulk contact update asked for through the public API (POST /api/v1/contacts/bulk,
-- behind API_V1_EXTRAS_ENABLED). A new, empty table, so plain indexes are fine.
-- items holds contact data while the job is open: a finished job has none (the check below), a contact erasure takes its
-- rows out of open jobs, and data.retention_sweep ends a job open for 24 hours and deletes every row after 7 days.
-- errors holds row numbers and codes only. Only the worker role reads or writes; the app role has no access.
-- api_key_id has no foreign key, like api_request_log: removing a key never makes a job fail.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE api_contact_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  api_key_id uuid NOT NULL,
  -- Digest of the key id and its Idempotency-Key (random without the header), and of the rows asked for.
  request_hash text NOT NULL,
  fingerprint text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  -- The rows, in order; an erased contact's row becomes null, so the others keep their number.
  items jsonb,
  total integer NOT NULL,
  next_index integer NOT NULL DEFAULT 0,
  updated_count integer NOT NULL DEFAULT 0,
  unchanged_count integer NOT NULL DEFAULT 0,
  errors jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CONSTRAINT api_contact_jobs_status_check CHECK (status IN ('queued','running','done','failed')),
  CONSTRAINT api_contact_jobs_hash_check CHECK (char_length(request_hash) <= 64 AND char_length(fingerprint) <= 64),
  CONSTRAINT api_contact_jobs_total_check CHECK (total BETWEEN 1 AND 500),
  CONSTRAINT api_contact_jobs_counts_check CHECK (next_index BETWEEN 0 AND total AND updated_count >= 0 AND unchanged_count >= 0),
  CONSTRAINT api_contact_jobs_errors_check CHECK (jsonb_typeof(errors) = 'array'),
  CONSTRAINT api_contact_jobs_finished_check CHECK (
    (status IN ('done','failed') AND items IS NULL AND finished_at IS NOT NULL)
    OR (status IN ('queued','running') AND items IS NOT NULL AND finished_at IS NULL)),
  CONSTRAINT api_contact_jobs_account_id_id_key UNIQUE (account_id, id),
  CONSTRAINT api_contact_jobs_account_id_request_hash_key UNIQUE (account_id, request_hash)
);
CREATE INDEX api_contact_jobs_account_created_idx ON api_contact_jobs (account_id, created_at DESC);
-- The open jobs: counted before each new one, searched by an erasure.
CREATE INDEX api_contact_jobs_open_idx ON api_contact_jobs (account_id) WHERE status IN ('queued','running');

ALTER TABLE api_contact_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_contact_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY worker_all ON api_contact_jobs FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
REVOKE ALL ON api_contact_jobs FROM PUBLIC, bodhinox_app, bodhinox_worker, bodhinox_auth;
GRANT SELECT, INSERT, UPDATE, DELETE ON api_contact_jobs TO bodhinox_worker;

COMMIT;
