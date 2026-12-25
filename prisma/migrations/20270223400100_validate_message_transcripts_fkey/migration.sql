-- v1.5-a: validates the key added NOT VALID in 20270223400010.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE message_transcripts VALIDATE CONSTRAINT message_transcripts_message_fkey;
COMMIT;
