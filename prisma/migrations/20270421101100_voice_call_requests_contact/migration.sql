-- ca3-c: a call that waits for a deleted contact is never made, and crm_merge_contacts finds and moves the requests through this key.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421101100_voice_call_requests_contact.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete or merge locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE contacts IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE voice_call_requests ADD CONSTRAINT voice_call_requests_contact_fkey FOREIGN KEY (account_id, contact_id)
  REFERENCES contacts(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270421101500
COMMIT;
