-- Store: what a variant costs the seller and its barcode. Staff only: no public page or feed reads the cost. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_variants
  ADD COLUMN cost_minor bigint,
  ADD COLUMN barcode text;
ALTER TABLE shop_variants ADD CONSTRAINT shop_variants_cost_barcode_check
  CHECK ((cost_minor IS NULL OR cost_minor >= 0) AND (barcode IS NULL OR barcode ~ '^[A-Za-z0-9-]{4,32}$')) NOT VALID;
GRANT UPDATE (cost_minor, barcode) ON shop_variants TO bodhinox_app;
COMMIT;
