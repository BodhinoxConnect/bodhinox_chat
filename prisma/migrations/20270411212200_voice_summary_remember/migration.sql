-- ca2-d: may a later call's agent be told this summary (src/lib/voice/memory.ts)? False for a new summary unless the reading model said
-- that the call needs no such care (src/lib/voice/postcall.ts). No reason is stored. Old rows stay true: the word list decides for them,
-- as before. The grants and policies of the table already fit: written once by the worker, read by the worker and the members.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411212200_voice_summary_remember.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE voice_call_summaries ADD COLUMN remember boolean NOT NULL DEFAULT true;
COMMIT;
