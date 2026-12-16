BEGIN;
SET LOCAL lock_timeout = '5s';

-- Validate the check 20270209300000_whatsapp_call_permissions added NOT VALID (both columns are new, so every
-- existing row has them NULL). VALIDATE takes a SHARE UPDATE EXCLUSIVE lock and does not block reads or writes.
ALTER TABLE whatsapp_call_settings VALIDATE CONSTRAINT whatsapp_call_settings_permission_template_check;
COMMIT;
