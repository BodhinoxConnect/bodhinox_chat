-- v3.4-e: a deleted message leaves the proposal without its evidence; the trigger ai_crm_proposals_message_gone then clears and dismisses it.
-- Alone in its file, parent first: one transaction must never hold locks on two parent tables, and a delete or merge locks the parent first.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270422100130_ai_crm_proposals_message_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE messages IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE ai_crm_proposals ADD CONSTRAINT ai_crm_proposals_message_fkey FOREIGN KEY (account_id, message_id)
  REFERENCES messages(account_id, id) ON DELETE SET NULL (message_id) NOT VALID; -- validated in 20270422100300

COMMIT;
