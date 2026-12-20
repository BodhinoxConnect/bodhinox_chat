-- v1.5-e: validates the keys added NOT VALID in 20270226100010 and 20270226100020.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270226100100_ai_agent_files_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_agent_files VALIDATE CONSTRAINT ai_agent_files_agent_fkey;
ALTER TABLE ai_agent_files VALIDATE CONSTRAINT ai_agent_files_media_fkey;
COMMIT;
