-- Validates the check added NOT VALID in 20270401100xxx (every existing row holds the empty value, so this only reads). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_variants VALIDATE CONSTRAINT shop_variants_cost_barcode_check;
COMMIT;
