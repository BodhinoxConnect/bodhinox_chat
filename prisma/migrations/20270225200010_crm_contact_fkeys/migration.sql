-- v2.1-d: a CRM link goes with its contact; a log row stays, without naming the contact. contacts is the only table of an earlier
-- release locked here (briefly, no row is checked). Validated in 20270225200100.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE crm_record_links ADD CONSTRAINT crm_record_links_contact_fkey FOREIGN KEY (account_id, contact_id)
  REFERENCES contacts(account_id, id) ON DELETE CASCADE NOT VALID;
ALTER TABLE crm_sync_log ADD CONSTRAINT crm_sync_log_contact_fkey FOREIGN KEY (account_id, contact_id)
  REFERENCES contacts(account_id, id) ON DELETE SET NULL (contact_id) NOT VALID;
COMMIT;
