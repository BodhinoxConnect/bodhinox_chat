-- S10b: checks the existing rows against the constraint from 20270411180005 (reads only; writes go on meanwhile).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411180006_sequence_sends_reason_marketing_off_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE sequence_message_sends VALIDATE CONSTRAINT sequence_message_sends_reason_check;
COMMIT;
