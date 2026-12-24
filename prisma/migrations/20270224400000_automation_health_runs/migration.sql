-- v1.5-k: what the automation health check found, one row per workspace and IST day (a later scan that day updates it).
--
-- findings holds codes, counts, ids and the short names members gave their own automations. Never customer text, an error
--   message, a run variable, a keyword or a phone number. explanations holds the AI's plain words by locale and finding id.
-- Both are cut at 60,000 bytes of JSON text (MAX_FINDINGS_BYTES). As jsonb the same value can be larger, so the checks allow
--   131072 bytes: a net for a mistake in the code, never the limit itself.
-- findings_hash lets a rescan with the same result keep the explanations; explain_claimed_at lets one request at a time ask the AI.
-- Members read, only the worker writes. New, empty table, so plain checks are fine. Rows are deleted after 90 days
--   (data.retention_sweep).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270224400000_automation_health_runs.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE automation_health_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  day date NOT NULL,
  findings jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(findings) = 'array' AND pg_column_size(findings) <= 131072),
  findings_hash text NOT NULL CHECK (findings_hash ~ '^[0-9a-f]{64}$'),
  truncated boolean NOT NULL DEFAULT false,
  failed_signals text[] NOT NULL DEFAULT '{}' CHECK (cardinality(failed_signals) <= 16),
  explanations jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(explanations) = 'object' AND pg_column_size(explanations) <= 131072),
  explain_claimed_at timestamptz,
  scanned_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, day)
);

ALTER TABLE automation_health_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE automation_health_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON automation_health_runs FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_all ON automation_health_runs FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON automation_health_runs TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON automation_health_runs TO bodhinox_worker;

COMMIT;
