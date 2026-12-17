-- v1.3-g: up to ten saved Polish prompts per workspace. The key on updated_by comes in the next file, so that this one
-- locks a single parent table (accounts).
BEGIN;
SET LOCAL lock_timeout = '5s';

-- position 0..9, unique per workspace: the database itself caps the list at ten.
CREATE TABLE ai_rewrite_prompts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  position smallint NOT NULL CHECK (position BETWEEN 0 AND 9),
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 40),
  instruction text NOT NULL CHECK (char_length(instruction) BETWEEN 1 AND 300),
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, position)
);
ALTER TABLE ai_rewrite_prompts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_rewrite_prompts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON ai_rewrite_prompts FOR SELECT TO bodhinox_app USING (account_id = app_account_id());
CREATE POLICY tenant_write ON ai_rewrite_prompts FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND (updated_by IS NULL OR updated_by = app_user_id()));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_rewrite_prompts TO bodhinox_app;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON ai_rewrite_prompts FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
