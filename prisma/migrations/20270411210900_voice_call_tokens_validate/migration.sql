-- ca1-b: validates the key added NOT VALID in 20270411210800. The table is new, so there is next to nothing to check.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411210900_voice_call_tokens_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE voice_call_tokens VALIDATE CONSTRAINT voice_call_tokens_call_fkey;
COMMIT;
