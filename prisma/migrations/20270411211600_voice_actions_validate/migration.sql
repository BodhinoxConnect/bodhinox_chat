-- ca2-b: validates the checks added NOT VALID in 20270411211400 and 20270411211500. Reads each table without blocking writes.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411211600_voice_actions_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE voice_agent_profiles VALIDATE CONSTRAINT voice_agent_profiles_allowed_actions_check;
ALTER TABLE voice_internal_receipts VALIDATE CONSTRAINT voice_internal_receipts_route_check;
ALTER TABLE voice_call_tokens VALIDATE CONSTRAINT voice_call_tokens_actions_check;
ALTER TABLE appointments VALIDATE CONSTRAINT appointments_source_check;
COMMIT;
