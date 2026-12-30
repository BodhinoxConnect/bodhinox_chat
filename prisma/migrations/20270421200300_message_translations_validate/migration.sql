-- v3.4-c: validates the key added NOT VALID in 20270421200100.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE message_translations VALIDATE CONSTRAINT message_translations_message_fkey;
COMMIT;
