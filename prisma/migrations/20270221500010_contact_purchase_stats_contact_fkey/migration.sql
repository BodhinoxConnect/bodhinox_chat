-- v1.4-i: a buyer's figures go with the contact (erasure, deletion, and the contact merged away). Alone in its file: one
-- transaction must never hold locks on two parent tables.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete or merge locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE contacts IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE contact_purchase_stats ADD CONSTRAINT contact_purchase_stats_contact_fkey FOREIGN KEY (account_id, contact_id)
  REFERENCES contacts(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270221500100

COMMIT;
