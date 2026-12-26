-- A01 features 225 and 227 together: the customer whose file stayed, because a forwarded copy or something else still uses
-- it, when a clear or delete removed their message. So the file still goes when that customer is erased, and once nothing
-- uses it. Null for every existing row. No foreign key: adding one would lock contacts together with this table; a contact
-- merge moves the id itself (src/lib/contacts/merge.ts).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE media_objects ADD COLUMN contact_id uuid;
COMMIT;
