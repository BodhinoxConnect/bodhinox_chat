BEGIN;
SET LOCAL lock_timeout = '5s';

-- Validate the check 20270311100100_whatsapp_calls_outside_hours added NOT VALID (the column is new, so every existing row
-- has false). VALIDATE takes a SHARE UPDATE EXCLUSIVE lock and does not block reads or writes.
ALTER TABLE whatsapp_calls VALIDATE CONSTRAINT whatsapp_calls_outside_hours_check;
COMMIT;
