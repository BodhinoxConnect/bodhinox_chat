-- v2.1-d: validates the keys added NOT VALID in 20270225200010.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE crm_record_links VALIDATE CONSTRAINT crm_record_links_contact_fkey;
ALTER TABLE crm_sync_log VALIDATE CONSTRAINT crm_sync_log_contact_fkey;
COMMIT;
