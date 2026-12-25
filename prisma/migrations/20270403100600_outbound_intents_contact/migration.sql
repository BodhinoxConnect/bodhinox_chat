-- A01 feature 225: the customer of an unclear send whose chat or messages were removed, so Needs review still names them.
-- crm_merge_contacts moves child rows by their foreign keys, so a merge moves these too. Null for every existing row.
-- contacts is locked first; both locks are short: the new column is empty and the key is validated in the next migration.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270403100600_outbound_intents_contact, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE contacts IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE outbound_intents ADD COLUMN contact_id uuid;
ALTER TABLE outbound_intents ADD CONSTRAINT outbound_intents_contact_fkey FOREIGN KEY (account_id, contact_id)
  REFERENCES contacts(account_id, id) ON DELETE SET NULL (contact_id) NOT VALID;
COMMIT;
