-- v1.5-j: website chat AI part 2 (WEBCHAT_AI_ENABLED, default off).
-- widget_agent_rules: up to ten ordered page rules per widget. The first rule whose '*' pattern matches the visitor's
-- page path picks the AI agent, the greeting and the starter questions (src/lib/webchat/agent-rules.ts). Patterns are
-- plain text with '*', never regular expressions. Deleting the agent keeps the rule (agent_id becomes NULL).
-- web_chat_sessions.last_page_url: the newest page of a reused visit (origin + path), written only while the switch is on.
-- Tenancy: composite foreign keys keep the widget and the agent inside the row's own workspace; forced row-level
-- security: members read, admins write, the worker reads. web_chat_sessions keeps its table-level grants.
-- Additive: a new table and a nullable column; its length check is NOT VALID here and validated in 20270302100100.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE widget_agent_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  web_widget_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 0 AND 9),
  pattern text NOT NULL CHECK (char_length(pattern) BETWEEN 1 AND 200),
  agent_id uuid,
  greeting text CHECK (greeting IS NULL OR char_length(greeting) <= 300),
  starters text[] NOT NULL DEFAULT '{}' CHECK (cardinality(starters) <= 4),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT widget_agent_rules_widget_fkey FOREIGN KEY (account_id, web_widget_id)
    REFERENCES web_widgets(account_id, id) ON DELETE CASCADE,
  CONSTRAINT widget_agent_rules_agent_fkey FOREIGN KEY (account_id, agent_id)
    REFERENCES ai_agents(account_id, id) ON DELETE SET NULL (agent_id),
  CONSTRAINT widget_agent_rules_position_key UNIQUE (account_id, web_widget_id, position),
  UNIQUE (account_id, id)
);

ALTER TABLE widget_agent_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE widget_agent_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON widget_agent_rules FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON widget_agent_rules FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE, DELETE ON widget_agent_rules TO bodhinox_app;
GRANT SELECT ON widget_agent_rules TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON widget_agent_rules
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE web_chat_sessions ADD COLUMN last_page_url text;
ALTER TABLE web_chat_sessions ADD CONSTRAINT web_chat_sessions_last_page_url_check
  CHECK (last_page_url IS NULL OR char_length(last_page_url) <= 2048) NOT VALID;

COMMIT;
