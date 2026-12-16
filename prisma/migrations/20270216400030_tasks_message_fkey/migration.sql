-- v1.3-h: tasks.message_id points at a message of the same workspace. Alone in its file: it briefly blocks writes to messages, and
-- one transaction must never hold locks on two of these busy tables.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE tasks ADD CONSTRAINT tasks_message_fkey FOREIGN KEY (account_id, message_id)
  REFERENCES messages(account_id, id) ON DELETE SET NULL (message_id) NOT VALID;

COMMIT;
