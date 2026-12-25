-- Store builder: a product's video address and the products chosen by hand to go with it. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_products
  ADD COLUMN video_url text,
  ADD COLUMN related_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE shop_products ADD CONSTRAINT shop_products_video_related_check
  CHECK ((video_url IS NULL OR (video_url ~ '^https://' AND char_length(video_url) <= 2048)) AND cardinality(related_ids) <= 12) NOT VALID;
GRANT UPDATE (video_url, related_ids) ON shop_products TO bodhinox_app;
COMMIT;
