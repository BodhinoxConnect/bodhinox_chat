-- v1.3-g: validates the checks and the key added NOT VALID in 20270218100000, 20270218100010 and 20270218100030.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_usage_log VALIDATE CONSTRAINT ai_usage_log_mode_check;
ALTER TABLE ai_workspace_settings VALIDATE CONSTRAINT ai_workspace_settings_rewrite_brand_tone_check;
ALTER TABLE ai_rewrite_prompts VALIDATE CONSTRAINT ai_rewrite_prompts_updated_by_fkey;
COMMIT;
