-- v1.3-j: an attribution goes with its conversation. Alone in its file: one transaction must never hold locks on two parent tables.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete or merge locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE conversations IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE chat_link_attributions ADD CONSTRAINT chat_link_attributions_conversation_fkey FOREIGN KEY (account_id, conversation_id)
  REFERENCES conversations(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270219300100

COMMIT;
