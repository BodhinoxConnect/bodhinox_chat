-- v1.5-e: the media library files (JPG or PNG pictures, documents) an admin allows one AI agent to send, beside the
-- messages in ai_agent_assets. The model only ever names a short id of a row in this list. Ids and the admin's own
-- "when to use it" note; no address or storage key. A new table, so no existing row is touched; nothing reads it for a
-- reply unless AI_MEDIA_REPLIES_ENABLED is "true". Its keys to ai_agents and media_objects are in 20270226100010 and
-- 20270226100020 (one table lock per file).
-- Members read, admins write, the worker reads; forced RLS keeps every row in its own workspace.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270226100000_ai_agent_files, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE ai_agent_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL,
  media_id uuid NOT NULL,
  when_to_use text NOT NULL DEFAULT '' CHECK (char_length(when_to_use) <= 200),
  position integer NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 99),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, agent_id, media_id)
);
CREATE INDEX ai_agent_files_media_idx ON ai_agent_files (account_id, media_id);
CREATE INDEX ai_agent_files_order_idx ON ai_agent_files (account_id, agent_id, position);

ALTER TABLE ai_agent_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_agent_files FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ai_agent_files FROM PUBLIC;
CREATE POLICY tenant_read ON ai_agent_files FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON ai_agent_files FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_agent_files TO bodhinox_app;
GRANT SELECT ON ai_agent_files TO bodhinox_worker;
COMMIT;
