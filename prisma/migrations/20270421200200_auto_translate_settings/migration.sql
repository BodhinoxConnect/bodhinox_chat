-- v3.4-c: translate every incoming message (off), and at most how many a day for the workspace.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_workspace_settings
  ADD COLUMN auto_translate_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN auto_translate_daily_limit integer NOT NULL DEFAULT 500,
  ADD CONSTRAINT ai_workspace_settings_auto_translate_daily_limit_check
    CHECK (auto_translate_daily_limit BETWEEN 1 AND 10000) NOT VALID; -- validated in 20270421200310

COMMIT;
