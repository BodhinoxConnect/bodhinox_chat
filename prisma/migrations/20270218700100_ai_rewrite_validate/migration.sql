-- v1.3-g: validates the checks added NOT VALID in 20270218700000_ai_rewrite.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_usage_log VALIDATE CONSTRAINT ai_usage_log_mode_check;
ALTER TABLE ai_workspace_settings VALIDATE CONSTRAINT ai_workspace_settings_rewrite_brand_tone_check;
COMMIT;
