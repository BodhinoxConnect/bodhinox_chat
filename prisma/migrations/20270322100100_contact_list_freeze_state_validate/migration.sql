-- v3.1-b: checks the constraint of 20270322100000 without blocking writes to contact_lists.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE contact_lists VALIDATE CONSTRAINT contact_lists_freeze_state_check;
COMMIT;
