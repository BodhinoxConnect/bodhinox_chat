-- v3.4-c: validates the check added NOT VALID in 20270421200200.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_workspace_settings VALIDATE CONSTRAINT ai_workspace_settings_auto_translate_daily_limit_check;
COMMIT;
