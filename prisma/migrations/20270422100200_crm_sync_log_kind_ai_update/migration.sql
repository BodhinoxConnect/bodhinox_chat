-- v3.4-e: the CRM log takes one more kind, ai_update: the list of 20270311200300 plus that kind. Validated in 20270422100300.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270422100200_crm_sync_log_kind_ai_update.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE crm_sync_log DROP CONSTRAINT crm_sync_log_kind_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE crm_sync_log ADD CONSTRAINT crm_sync_log_kind_check
  CHECK (kind IN ('contact_push', 'record_refresh', 'chat_log', 'ai_summary', 'call_log', 'chat_link', 'contact_update', 'ai_update')) NOT VALID;

COMMIT;
