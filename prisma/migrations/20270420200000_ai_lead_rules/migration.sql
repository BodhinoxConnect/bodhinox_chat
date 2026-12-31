-- v3.4-a: a workspace's own scoring rules for leads, at most five: one plain sentence and the points the code adds when the AI finds it
-- true. Acts only while AI_HOT_LEADS_ENABLED is on. Admins and owners write, agents and above read, the worker only reads. Text of the
-- workspace, no customer content. No feed trigger, no realtime publication.
-- Additive: a new, empty table. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270420200000_ai_lead_rules.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE ai_lead_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  position smallint NOT NULL CHECK (position BETWEEN 0 AND 4),
  text text NOT NULL CHECK (char_length(text) BETWEEN 3 AND 120 AND text !~ '[[:cntrl:]]'),
  points smallint NOT NULL CHECK (points BETWEEN -20 AND 20 AND points <> 0),
  enabled boolean NOT NULL DEFAULT true,
  -- The member who saved it last (audit only, no key: it stays when the member leaves).
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_lead_rules_position_key UNIQUE (account_id, position)
);

ALTER TABLE ai_lead_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_lead_rules FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ai_lead_rules FROM PUBLIC;
CREATE POLICY agent_read ON ai_lead_rules FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY admin_write ON ai_lead_rules FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_read ON ai_lead_rules FOR SELECT TO bodhinox_worker
  USING (account_id = app_account_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_lead_rules TO bodhinox_app;
GRANT SELECT ON ai_lead_rules TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON ai_lead_rules FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
