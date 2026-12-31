-- v3.4-e: a proposal goes with its chat, and a merge moves it (crm_merge_contacts follows every foreign key to conversations).
-- Alone in its file, parent first: one transaction must never hold locks on two parent tables, and a delete or merge locks the parent first.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270422100120_ai_crm_proposals_conversation_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE conversations IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE ai_crm_proposals ADD CONSTRAINT ai_crm_proposals_conversation_fkey FOREIGN KEY (account_id, conversation_id)
  REFERENCES conversations(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270422100300

COMMIT;
