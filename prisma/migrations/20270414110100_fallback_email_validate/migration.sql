-- v2.3-e: validates the check of 20270414110000. VALIDATE CONSTRAINT holds SHARE UPDATE EXCLUSIVE, so reads and writes continue.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270414110100_fallback_email_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE message_fallback_steps VALIDATE CONSTRAINT message_fallback_steps_channel_check;

COMMIT;
