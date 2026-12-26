-- A01: mutes and unread marks belong to a chat of the same workspace and go with it. Alone in its file: it briefly blocks writes to conversations,
-- and one transaction must never hold locks on two busy tables.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE conversation_member_state ADD CONSTRAINT conversation_member_state_conversation_fkey FOREIGN KEY (account_id, conversation_id)
  REFERENCES conversations(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270410110200

COMMIT;
