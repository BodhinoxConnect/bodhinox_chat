BEGIN;
SET LOCAL lock_timeout = '5s';

-- Validate the check 20270311100000_whatsapp_call_hours added NOT VALID (its columns are new, so every existing row has
-- the defaults). VALIDATE takes a SHARE UPDATE EXCLUSIVE lock and does not block reads or writes.
ALTER TABLE whatsapp_call_settings VALIDATE CONSTRAINT whatsapp_call_settings_call_hours_check;
COMMIT;
