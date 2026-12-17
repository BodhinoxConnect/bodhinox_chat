-- v2.0-e2: the workspace switch "Write out recorded calls". Off until an admin turns it on.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE whatsapp_call_recording_settings ADD COLUMN transcripts_enabled boolean NOT NULL DEFAULT false;
COMMIT;
