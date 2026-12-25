-- v2.2-f: a claimed code points to its contact. crm_merge_contacts moves child rows by their foreign keys to contacts, so without this
-- key a merge would lose the claim. Alone in its file: it briefly blocks writes to contacts (locked first), and one transaction
-- must never hold locks on two tables in use.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270315200100_web_popup_codes_contact_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE contacts IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE web_popup_codes ADD CONSTRAINT web_popup_codes_contact_fkey FOREIGN KEY (account_id, contact_id)
  REFERENCES contacts(account_id, id) ON DELETE SET NULL (contact_id) NOT VALID; -- validated in 20270315200200
COMMIT;
