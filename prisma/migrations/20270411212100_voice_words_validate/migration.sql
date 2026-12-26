-- ca2-d: validates the check added NOT VALID in 20270411212000. Reads the table without blocking writes.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411212100_voice_words_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE voice_settings VALIDATE CONSTRAINT voice_settings_words_check;
COMMIT;
