-- ie-g: an enquiry points to its contact. crm_merge_contacts moves child rows by their foreign keys to contacts, so without this key a
-- merge would lose the link. Alone in its file: it briefly blocks writes to contacts (locked first), and one transaction must never hold
-- locks on two tables in use.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270314200100_indiamart_leads_contact_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE contacts IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE indiamart_leads ADD CONSTRAINT indiamart_leads_contact_fkey FOREIGN KEY (account_id, contact_id)
  REFERENCES contacts(account_id, id) ON DELETE SET NULL (contact_id) NOT VALID; -- validated in 20270314200200
COMMIT;
