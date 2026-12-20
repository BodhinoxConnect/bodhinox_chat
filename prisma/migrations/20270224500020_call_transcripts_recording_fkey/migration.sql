-- v2.0-e2: a call transcript goes with its recording. Alone in its file: it briefly blocks writes to whatsapp_call_recordings, and one
-- transaction must never hold locks on two of these tables.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE whatsapp_call_transcripts ADD CONSTRAINT whatsapp_call_transcripts_recording_fkey FOREIGN KEY (account_id, recording_id)
  REFERENCES whatsapp_call_recordings(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270224500100
COMMIT;
