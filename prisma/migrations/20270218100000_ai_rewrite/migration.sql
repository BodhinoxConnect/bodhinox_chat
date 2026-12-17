-- v1.3-g: Polish (AI rewrite of the typed message): the workspace switch and the brand tone. Used only while
-- AI_REWRITE_ENABLED is on. The usage-log mode and the saved prompts come in the next three files.
-- One table per file: holding locks on two busy tables in one transaction could deadlock with live traffic.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_workspace_settings ADD COLUMN rewrite_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE ai_workspace_settings ADD COLUMN rewrite_brand_tone text;
ALTER TABLE ai_workspace_settings ADD CONSTRAINT ai_workspace_settings_rewrite_brand_tone_check
  CHECK (rewrite_brand_tone IS NULL OR char_length(rewrite_brand_tone) BETWEEN 1 AND 300) NOT VALID; -- validated in 20270218100100

COMMIT;
