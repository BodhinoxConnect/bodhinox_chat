-- A01 feature 225: the customer of an unclear send whose chat or messages were removed, so Needs review still names them.
-- Null for every existing row. No foreign key: adding one would lock contacts together with this table. Readers join the
-- contact and show none when it is gone; a contact merge moves the id itself (src/lib/contacts/merge.ts).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE outbound_intents ADD COLUMN contact_id uuid;
COMMIT;
