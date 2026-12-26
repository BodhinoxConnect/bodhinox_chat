-- A04 (197): a reminder can be about one message, and can also come by email (INBOX_SCHEDULE_TOOLS_ENABLED, off by default).
-- The key to the message comes in 20270413224700. The app sets the message only when it makes the reminder.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413224500_conversation_reminders_message, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE conversation_reminders
  ADD COLUMN message_id uuid,
  ADD COLUMN also_email boolean NOT NULL DEFAULT false;
GRANT INSERT (message_id, also_email) ON conversation_reminders TO bodhinox_app;
GRANT UPDATE (also_email) ON conversation_reminders TO bodhinox_app;
COMMIT;
