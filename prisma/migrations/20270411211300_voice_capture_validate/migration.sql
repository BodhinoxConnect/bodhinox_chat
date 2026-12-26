-- ca2-a: validates the check added NOT VALID in 20270411211200.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411211300_voice_capture_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE voice_agent_profiles VALIDATE CONSTRAINT voice_agent_profiles_capture_fields_check;
COMMIT;
