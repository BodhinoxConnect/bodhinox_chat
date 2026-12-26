BEGIN;
SET LOCAL lock_timeout = '5s';

-- Validate the check 20270411170002_contacts_first_message added NOT VALID (the column is new, so every existing row has it NULL).
-- VALIDATE takes a SHARE UPDATE EXCLUSIVE lock and does not block reads or writes.
ALTER TABLE contacts VALIDATE CONSTRAINT contacts_first_message_text_check;
COMMIT;
