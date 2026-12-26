-- ca2-d: the names a workspace wants the AI to hear and say correctly (src/lib/voice/words.ts): [{"word": "...", "say": {"hi-IN": "..."}}].
-- One list, always read and saved whole. The grants and policies of the table already fit: members read, admins write, the worker reads.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411212000_voice_words.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE voice_settings ADD COLUMN words jsonb NOT NULL DEFAULT '[]';
ALTER TABLE voice_settings ADD CONSTRAINT voice_settings_words_check
  CHECK (jsonb_typeof(words) = 'array' AND octet_length(words::text) <= 32768) NOT VALID; -- validated in 20270411212100
COMMIT;
