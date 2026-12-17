-- v1.5-b (the AI and keyword rules understand voice notes): whether this agent answers voice notes, off by default. ai_agents
-- keeps its forced RLS and grants (admins write). The transcripts' column is in the next migration: one busy table each.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_agents ADD COLUMN answer_voice_notes boolean NOT NULL DEFAULT false;
COMMIT;
