-- v3.4-b: a suggestion goes with its contact (erasure), and a merge moves it (crm_merge_contacts follows every foreign key to contacts).
-- Alone in its file: one transaction must never hold locks on two parent tables.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270418200400_ai_contact_suggestions_contact_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete or merge locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE contacts IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE ai_contact_suggestions ADD CONSTRAINT ai_contact_suggestions_contact_fkey FOREIGN KEY (account_id, contact_id)
  REFERENCES contacts(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270418200600

COMMIT;
