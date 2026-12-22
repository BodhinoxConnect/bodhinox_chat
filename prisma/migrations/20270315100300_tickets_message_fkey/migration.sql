-- v2.2-d: a ticket points to the message it was opened from; deleting the message keeps the ticket. Alone in its file: it briefly blocks writes to messages
-- (locked first), and one transaction must never hold locks on two tables in use.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270315100300_tickets_message_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE messages IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE tickets ADD CONSTRAINT tickets_message_fkey FOREIGN KEY (account_id, message_id)
  REFERENCES messages(account_id, id) ON DELETE SET NULL (message_id) NOT VALID; -- validated in 20270315100600
COMMIT;
