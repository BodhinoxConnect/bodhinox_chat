-- v1.5-a: the workspace switch for voice note transcripts. Used only while VOICE_TRANSCRIPTS_ENABLED is on.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ai_workspace_settings ADD COLUMN transcripts_enabled boolean NOT NULL DEFAULT false;

COMMIT;
