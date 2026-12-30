-- v3.4-e: validates the checks and keys of 20270422100110 to 20270422100200 (every stored row passes: the table is new, one kind was only
-- added). VALIDATE CONSTRAINT holds SHARE UPDATE EXCLUSIVE, so reads and writes go on.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270422100300_ai_crm_proposals_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_crm_proposals VALIDATE CONSTRAINT ai_crm_proposals_contact_fkey;
ALTER TABLE ai_crm_proposals VALIDATE CONSTRAINT ai_crm_proposals_conversation_fkey;
ALTER TABLE ai_crm_proposals VALIDATE CONSTRAINT ai_crm_proposals_message_fkey;
ALTER TABLE crm_sync_log VALIDATE CONSTRAINT crm_sync_log_kind_check;
COMMIT;
