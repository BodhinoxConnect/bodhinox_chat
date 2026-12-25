-- left-b: the CRM log takes one more kind, contact_update. The new check allows everything the old one did. Validated in 20270311200500.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270311200300_crm_sync_log_kind_contact_update.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE crm_sync_log DROP CONSTRAINT crm_sync_log_kind_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE crm_sync_log ADD CONSTRAINT crm_sync_log_kind_check
  CHECK (kind IN ('contact_push', 'record_refresh', 'chat_log', 'ai_summary', 'call_log', 'chat_link', 'contact_update')) NOT VALID;

COMMIT;
