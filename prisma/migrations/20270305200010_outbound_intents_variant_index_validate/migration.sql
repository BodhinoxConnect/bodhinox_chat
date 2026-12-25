-- v2.4-i: validates outbound_intents_variant_index_check (every existing row is NULL). VALIDATE takes a
-- SHARE UPDATE EXCLUSIVE lock, so sends keep going while it scans.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE outbound_intents VALIDATE CONSTRAINT outbound_intents_variant_index_check;

COMMIT;
