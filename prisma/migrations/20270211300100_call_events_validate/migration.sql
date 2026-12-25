BEGIN;
SET LOCAL lock_timeout = '5s';

-- Validate the source check 20270211300000_call_events re-added NOT VALID (a superset of the old one, so every existing
-- row passes). VALIDATE takes a SHARE UPDATE EXCLUSIVE lock and does not block reads or writes.
ALTER TABLE whatsapp_call_permission_events VALIDATE CONSTRAINT whatsapp_call_permission_events_source_check;
COMMIT;
