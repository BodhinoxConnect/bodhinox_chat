-- v2.3-d: a backup goes with its contact, and a merge moves it (crm_merge_contacts follows every foreign key to contacts). Alone in its file:
-- one transaction must never hold locks on two parent tables.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270414100400_message_fallbacks_contact_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete or merge locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE contacts IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE message_fallbacks ADD CONSTRAINT message_fallbacks_contact_fkey FOREIGN KEY (account_id, contact_id)
  REFERENCES contacts(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270414100600

COMMIT;
