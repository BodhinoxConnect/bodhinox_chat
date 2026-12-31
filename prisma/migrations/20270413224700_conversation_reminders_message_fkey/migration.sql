-- A04 (197): when its message is deleted, a reminder stays on the chat. A key between two tables in use has to lock both (row writes
-- only, for a moment; there is nothing to check yet). messages comes first: deleting a chat cascades to messages and then to
-- conversation_reminders, and nothing writes them in the other order. Validated in 20270413224800.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413224700_conversation_reminders_message_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE messages IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE conversation_reminders IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE conversation_reminders ADD CONSTRAINT conversation_reminders_message_fkey FOREIGN KEY (account_id, message_id)
  REFERENCES messages(account_id, id) ON DELETE SET NULL (message_id) NOT VALID;
COMMIT;
