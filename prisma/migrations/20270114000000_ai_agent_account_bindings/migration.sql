-- Where the AI answers, per WhatsApp number and per Instagram account (managed AI, PR 9).
--
-- One row says whether one agent answers on one connected account. No row is the default: the agent
-- answers there when it has that channel (today's behaviour), so this migration writes no rows and
-- changes no workspace's replies on deploy, and a newly connected number or account is answered by
-- default. enabled=false: this agent never answers on this account. enabled=true: an explicit choice,
-- which wins over agents that cover the account only by default (src/lib/ai/agents.ts chooseAgent).
--
-- The workspace switches ai_configs.auto_reply_enabled (WhatsApp) and instagram_auto_reply_enabled stay
-- and the worker keeps reading them; src/lib/ai/agent-accounts.ts keeps them in step with these rows.
--
-- Tenancy: composite foreign keys keep the agent, the number and the Instagram account inside the
-- row's own workspace, and forced row-level security limits every read and write to the current
-- workspace: members read, admins write, the worker reads. Ids only: no tokens, numbers or handles.
-- Additive: a new table.
SET LOCAL lock_timeout = '5s';

CREATE TABLE ai_agent_account_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('whatsapp','instagram')),
  whatsapp_config_id uuid,
  instagram_account_id uuid,
  enabled boolean NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_agent_account_bindings_target_check CHECK (
    (channel = 'whatsapp' AND whatsapp_config_id IS NOT NULL AND instagram_account_id IS NULL)
    OR (channel = 'instagram' AND instagram_account_id IS NOT NULL AND whatsapp_config_id IS NULL)),
  CONSTRAINT ai_agent_account_bindings_agent_fkey FOREIGN KEY (account_id, agent_id)
    REFERENCES ai_agents(account_id, id) ON DELETE CASCADE,
  CONSTRAINT ai_agent_account_bindings_number_fkey FOREIGN KEY (account_id, whatsapp_config_id)
    REFERENCES whatsapp_config(account_id, id) ON DELETE CASCADE,
  CONSTRAINT ai_agent_account_bindings_instagram_fkey FOREIGN KEY (account_id, instagram_account_id)
    REFERENCES instagram_accounts(account_id, id) ON DELETE CASCADE,
  UNIQUE (account_id, id)
);
CREATE UNIQUE INDEX ai_agent_account_bindings_number_key ON ai_agent_account_bindings (account_id, agent_id, whatsapp_config_id)
  WHERE whatsapp_config_id IS NOT NULL;
CREATE UNIQUE INDEX ai_agent_account_bindings_instagram_key ON ai_agent_account_bindings (account_id, agent_id, instagram_account_id)
  WHERE instagram_account_id IS NOT NULL;
CREATE INDEX ai_agent_account_bindings_number_idx ON ai_agent_account_bindings (account_id, whatsapp_config_id)
  WHERE whatsapp_config_id IS NOT NULL;
CREATE INDEX ai_agent_account_bindings_instagram_idx ON ai_agent_account_bindings (account_id, instagram_account_id)
  WHERE instagram_account_id IS NOT NULL;

ALTER TABLE ai_agent_account_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_agent_account_bindings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON ai_agent_account_bindings FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON ai_agent_account_bindings FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_agent_account_bindings TO bodhinox_app;
GRANT SELECT ON ai_agent_account_bindings TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON ai_agent_account_bindings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
