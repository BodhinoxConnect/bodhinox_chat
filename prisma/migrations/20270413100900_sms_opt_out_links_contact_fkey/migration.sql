-- v2.3-b: a stop link goes with its contact, and a merge moves it (crm_merge_contacts follows every foreign key to contacts). Alone in its file:
-- one transaction must never hold locks on two parent tables.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413100900_sms_opt_out_links_contact_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete or merge locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE contacts IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE sms_opt_out_links ADD CONSTRAINT sms_opt_out_links_contact_fkey FOREIGN KEY (account_id, contact_id)
  REFERENCES contacts(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270413101000

COMMIT;
