-- v1.5-d: the saved messages and approved templates an admin allows one AI agent to send (at most 10 per agent, kept by
-- src/lib/ai/agent-assets.ts). The model only ever names a short id of a row in this list. Ids and the admin's own
-- "when to use it" note; no message content. A new table, so no existing row is touched. Its keys to ai_agents,
-- quick_replies and message_templates are in 20270225100020 to 20270225100040 (one table lock per file).
-- Members read, admins write, the worker reads; forced RLS keeps every row in its own workspace.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270225100010_ai_agent_assets, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE ai_agent_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL,
  kind text NOT NULL,
  quick_reply_id uuid,
  template_id uuid,
  when_to_use text NOT NULL DEFAULT '' CHECK (char_length(when_to_use) <= 200),
  position integer NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 99),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_agent_assets_kind_check CHECK (kind IN ('saved_message','template')),
  CONSTRAINT ai_agent_assets_target_check CHECK (
    (kind = 'saved_message' AND quick_reply_id IS NOT NULL AND template_id IS NULL)
    OR (kind = 'template' AND template_id IS NOT NULL AND quick_reply_id IS NULL)),
  UNIQUE (account_id, id)
);
CREATE UNIQUE INDEX ai_agent_assets_saved_key ON ai_agent_assets (account_id, agent_id, quick_reply_id) WHERE quick_reply_id IS NOT NULL;
CREATE UNIQUE INDEX ai_agent_assets_template_key ON ai_agent_assets (account_id, agent_id, template_id) WHERE template_id IS NOT NULL;
CREATE INDEX ai_agent_assets_saved_idx ON ai_agent_assets (account_id, quick_reply_id) WHERE quick_reply_id IS NOT NULL;
CREATE INDEX ai_agent_assets_template_idx ON ai_agent_assets (account_id, template_id) WHERE template_id IS NOT NULL;
CREATE INDEX ai_agent_assets_order_idx ON ai_agent_assets (account_id, agent_id, position);

ALTER TABLE ai_agent_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_agent_assets FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ai_agent_assets FROM PUBLIC;
CREATE POLICY tenant_read ON ai_agent_assets FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON ai_agent_assets FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_agent_assets TO bodhinox_app;
GRANT SELECT ON ai_agent_assets TO bodhinox_worker;
COMMIT;
