-- Store builder: a collection's own picture, search listing and place in the list of collections. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_collections
  ADD COLUMN image text,
  ADD COLUMN seo_title text,
  ADD COLUMN seo_description text,
  ADD COLUMN position integer NOT NULL DEFAULT 0;
ALTER TABLE shop_collections ADD CONSTRAINT shop_collections_listing_check
  CHECK ((image IS NULL OR (image ~ '^(media:[0-9a-f-]{36}|https://.+)$' AND char_length(image) <= 2048)) AND (seo_title IS NULL OR char_length(btrim(seo_title)) BETWEEN 1 AND 70) AND (seo_description IS NULL OR char_length(btrim(seo_description)) BETWEEN 1 AND 160) AND position BETWEEN 0 AND 10000) NOT VALID;
-- UPDATE on this table is granted per column.
GRANT UPDATE (image, seo_title, seo_description, position) ON shop_collections TO bodhinox_app;
COMMIT;
