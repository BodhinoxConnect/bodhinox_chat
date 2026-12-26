-- v2.2-d: a ticket points to its chat; deleting the chat keeps the ticket. Combining two chats (crm_merge_contacts) moves tickets by this key. Alone in its file: it briefly blocks writes to conversations
-- (locked first), and one transaction must never hold locks on two tables in use.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270315100200_tickets_conversation_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE conversations IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE tickets ADD CONSTRAINT tickets_conversation_fkey FOREIGN KEY (account_id, conversation_id)
  REFERENCES conversations(account_id, id) ON DELETE SET NULL (conversation_id) NOT VALID; -- validated in 20270315100600
COMMIT;
