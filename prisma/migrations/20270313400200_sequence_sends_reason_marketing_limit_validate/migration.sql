-- ie-a: checks the existing rows against the constraint from 20270313400100 (reads only; writes go on meanwhile).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270313400200_sequence_sends_reason_marketing_limit_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE sequence_message_sends VALIDATE CONSTRAINT sequence_message_sends_reason_check;
COMMIT;
