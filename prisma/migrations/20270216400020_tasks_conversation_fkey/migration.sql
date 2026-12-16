-- v1.3-h: tasks.conversation_id points at a conversation of the same workspace. Alone in its file: it briefly blocks writes to conversations, and
-- one transaction must never hold locks on two of these busy tables.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE tasks ADD CONSTRAINT tasks_conversation_fkey FOREIGN KEY (account_id, conversation_id)
  REFERENCES conversations(account_id, id) ON DELETE SET NULL (conversation_id) NOT VALID;

COMMIT;
