-- v1.5-b: the voice note was handed to the AI reply, so it counts as a customer message the AI can read. message_transcripts
-- keeps its forced RLS and grants: only the worker role writes it.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE message_transcripts ADD COLUMN for_ai_reply boolean NOT NULL DEFAULT false;
COMMIT;
