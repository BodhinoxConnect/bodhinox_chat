-- Store builder: a category's own picture, words and search listing. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_categories
  ADD COLUMN image text,
  ADD COLUMN description text,
  ADD COLUMN seo_title text,
  ADD COLUMN seo_description text;
ALTER TABLE shop_categories ADD CONSTRAINT shop_categories_listing_check
  CHECK ((image IS NULL OR (image ~ '^(media:[0-9a-f-]{36}|https://.+)$' AND char_length(image) <= 2048)) AND (description IS NULL OR char_length(description) <= 2000) AND (seo_title IS NULL OR char_length(btrim(seo_title)) BETWEEN 1 AND 70) AND (seo_description IS NULL OR char_length(btrim(seo_description)) BETWEEN 1 AND 160)) NOT VALID;
GRANT UPDATE (image, description, seo_title, seo_description) ON shop_categories TO bodhinox_app;
COMMIT;
