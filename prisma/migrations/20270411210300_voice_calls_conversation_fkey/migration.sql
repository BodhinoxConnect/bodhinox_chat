-- ca1-a: a call outlives its conversation (conversation_id becomes NULL).
-- One existing table per file: one transaction must never hold locks on two parent tables.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411210300_voice_calls_conversation_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete or merge locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE conversations IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE voice_calls ADD CONSTRAINT voice_calls_conversation_fkey FOREIGN KEY (account_id, conversation_id)
  REFERENCES conversations(account_id, id) ON DELETE SET NULL (conversation_id) NOT VALID; -- validated in 20270411210500
COMMIT;
