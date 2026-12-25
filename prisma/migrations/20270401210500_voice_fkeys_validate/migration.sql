-- ca1-a: validates the six keys added NOT VALID in 20270401210100 to 20270401210400. The tables are new, so there is next to nothing to
-- check, and row writes go on meanwhile.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270401210500_voice_fkeys_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE voice_lines VALIDATE CONSTRAINT voice_lines_agent_fkey;
ALTER TABLE voice_agent_profiles VALIDATE CONSTRAINT voice_agent_profiles_agent_fkey;
ALTER TABLE voice_calls VALIDATE CONSTRAINT voice_calls_agent_fkey;
ALTER TABLE voice_calls VALIDATE CONSTRAINT voice_calls_contact_fkey;
ALTER TABLE voice_calls VALIDATE CONSTRAINT voice_calls_conversation_fkey;
ALTER TABLE voice_calls VALIDATE CONSTRAINT voice_calls_whatsapp_call_fkey;
COMMIT;
