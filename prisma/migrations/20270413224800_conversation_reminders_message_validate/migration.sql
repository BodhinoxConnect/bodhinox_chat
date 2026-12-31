-- A04: validates the key of 20270413224700. Row writes go on meanwhile.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413224800_conversation_reminders_message_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE conversation_reminders VALIDATE CONSTRAINT conversation_reminders_message_fkey;
COMMIT;
