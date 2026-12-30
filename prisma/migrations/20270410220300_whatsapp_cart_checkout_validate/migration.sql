-- Validates the check added NOT VALID in 20270410220000 (every row holds the default; reads and writes go on). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE commerce_settings VALIDATE CONSTRAINT commerce_settings_whatsapp_cart_checkout_check;
COMMIT;
