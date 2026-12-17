-- v2.0-e2: validates the keys added NOT VALID in 20270224500020 and 20270224500030.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE whatsapp_call_transcripts VALIDATE CONSTRAINT whatsapp_call_transcripts_recording_fkey;
ALTER TABLE whatsapp_call_transcripts VALIDATE CONSTRAINT whatsapp_call_transcripts_call_fkey;
COMMIT;
