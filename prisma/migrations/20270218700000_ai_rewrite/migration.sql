-- v1.3-g: Polish (AI rewrite of the typed message). The workspace switch and the brand tone, up to ten
-- saved prompts per workspace, and one more ai_usage_log mode. Used only while AI_REWRITE_ENABLED is on.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_workspace_settings ADD COLUMN rewrite_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE ai_workspace_settings ADD COLUMN rewrite_brand_tone text;
ALTER TABLE ai_workspace_settings ADD CONSTRAINT ai_workspace_settings_rewrite_brand_tone_check
  CHECK (rewrite_brand_tone IS NULL OR char_length(rewrite_brand_tone) BETWEEN 1 AND 300) NOT VALID;

-- The nine modes of 20270107000000_ai_usage_cost plus rewrite. Both checks are validated in 20270218700100.
ALTER TABLE ai_usage_log DROP CONSTRAINT ai_usage_log_mode_check; -- additive-exception: widened to allow rewrite; re-added below
ALTER TABLE ai_usage_log ADD CONSTRAINT ai_usage_log_mode_check
  CHECK (mode IN ('auto_reply','draft','summary','suggest','assess','insights','label','translate','embedding','rewrite')) NOT VALID;

-- position 0..9, unique per workspace: the database itself caps the list at ten.
CREATE TABLE ai_rewrite_prompts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  position smallint NOT NULL CHECK (position BETWEEN 0 AND 9),
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 40),
  instruction text NOT NULL CHECK (char_length(instruction) BETWEEN 1 AND 300),
  updated_by uuid REFERENCES auth_users(id) ON DELETE SET NULL,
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
