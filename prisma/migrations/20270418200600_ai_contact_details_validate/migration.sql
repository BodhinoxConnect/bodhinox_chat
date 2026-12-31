-- v3.4-b: validates what 20270418200000, 200100, 200400 and 200500 added NOT VALID. VALIDATE CONSTRAINT holds SHARE UPDATE EXCLUSIVE, so
-- reads and writes continue.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270418200600_ai_contact_details_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE tags VALIDATE CONSTRAINT tags_ai_remove_when_check;
ALTER TABLE tags VALIDATE CONSTRAINT tags_ai_may_remove_needs_when_check;
ALTER TABLE ai_workspace_settings VALIDATE CONSTRAINT ai_workspace_settings_call_detail_fields_check;
ALTER TABLE ai_contact_suggestions VALIDATE CONSTRAINT ai_contact_suggestions_contact_fkey;
ALTER TABLE ai_contact_suggestions VALIDATE CONSTRAINT ai_contact_suggestions_recording_fkey;

COMMIT;
