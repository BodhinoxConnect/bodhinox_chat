-- A01 feature 225: checks the key added by 20270403100600 (reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE outbound_intents VALIDATE CONSTRAINT outbound_intents_contact_fkey;
COMMIT;
