-- v3.4-b: a suggestion goes with the recording it was heard in (retention, an admin's delete). Alone in its file, parent first, as
-- 20270418200400.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270418200500_ai_contact_suggestions_recording_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE whatsapp_call_recordings IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE ai_contact_suggestions ADD CONSTRAINT ai_contact_suggestions_recording_fkey FOREIGN KEY (account_id, recording_id)
  REFERENCES whatsapp_call_recordings(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270418200600

COMMIT;
