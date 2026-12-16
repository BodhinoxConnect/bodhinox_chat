-- v1.3-c: failing calls on a workspace's own AI key (src/lib/ai/workspace-key-alert.ts). Reason codes and
-- counts only, never the prompt, the reply, the provider's error text or a key. At most one row per workspace
-- and code (nine codes), so there is no retention sweep. Written only by the server's worker client; admins
-- read their own workspace's rows for the banner in AI setup.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE ai_workspace_key_failures (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  code text NOT NULL CHECK (code ~ '^[a-z_]{1,40}$'),
  -- The UTC day `count` belongs to.
  day date NOT NULL,
  count integer NOT NULL DEFAULT 1 CHECK (count > 0),
  -- A 30-minute window that starts at a failure and restarts at the first failure after it ended.
  window_started_at timestamptz NOT NULL DEFAULT now(),
  window_count integer NOT NULL DEFAULT 1 CHECK (window_count > 0),
  last_at timestamptz NOT NULL DEFAULT now(),
  -- The UTC day owners and admins were last told.
  alerted_day date,
  PRIMARY KEY (account_id, code)
);

ALTER TABLE ai_workspace_key_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_workspace_key_failures FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON ai_workspace_key_failures FOR SELECT TO bodhinox_app, bodhinox_worker USING (account_id = app_account_id());
CREATE POLICY worker_write ON ai_workspace_key_failures FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON ai_workspace_key_failures TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_workspace_key_failures TO bodhinox_worker;

COMMIT;
