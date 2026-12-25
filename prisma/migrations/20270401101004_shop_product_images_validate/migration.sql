-- Validates the check added NOT VALID in 20270401100xxx (every existing row holds the empty value, so this only reads). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_product_images VALIDATE CONSTRAINT shop_product_images_alt_check;
COMMIT;
