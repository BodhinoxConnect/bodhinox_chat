-- Store builder: what a product picture shows, for screen readers and search. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_product_images ADD COLUMN alt text;
ALTER TABLE shop_product_images ADD CONSTRAINT shop_product_images_alt_check
  CHECK (alt IS NULL OR char_length(btrim(alt)) BETWEEN 1 AND 200) NOT VALID;
GRANT UPDATE (alt) ON shop_product_images TO bodhinox_app;
COMMIT;
