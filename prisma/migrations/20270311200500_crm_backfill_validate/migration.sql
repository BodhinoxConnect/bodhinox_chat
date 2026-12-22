-- left-b: validates the key and checks added NOT VALID in 20270311200100, 20270311200200 and 20270311200300.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE crm_backfill_runs VALIDATE CONSTRAINT crm_backfill_runs_connection_fkey;
ALTER TABLE crm_record_links VALIDATE CONSTRAINT crm_record_links_pushed_hashes_check;
ALTER TABLE crm_sync_log VALIDATE CONSTRAINT crm_sync_log_kind_check;
COMMIT;
