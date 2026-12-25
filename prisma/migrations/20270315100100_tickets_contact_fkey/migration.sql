-- v2.2-d: a ticket points to its contact. crm_merge_contacts moves child rows by their foreign keys, so this key is also what makes a merge move tickets. Alone in its file: it briefly blocks writes to contacts
-- (locked first), and one transaction must never hold locks on two tables in use.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270315100100_tickets_contact_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE contacts IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE tickets ADD CONSTRAINT tickets_contact_fkey FOREIGN KEY (account_id, contact_id)
  REFERENCES contacts(account_id, id) ON DELETE SET NULL (contact_id) NOT VALID; -- validated in 20270315100600
COMMIT;
