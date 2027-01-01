-- Backlog 307: the link page's own search and sharing title, description and picture. Additive; empty changes nothing.
-- image is a library picture ('media:<id>') or an https address, the same rules as shop_collections_listing_check.
-- The check is NOT VALID here and validated in 20270425100100_link_page_sharing_validate.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270425100000_link_page_sharing.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_link_page
  ADD COLUMN image text,
  ADD COLUMN seo_title text,
  ADD COLUMN seo_description text;
ALTER TABLE shop_link_page ADD CONSTRAINT shop_link_page_listing_check
  CHECK ((image IS NULL OR (image ~ '^(media:[0-9a-f-]{36}|https://.+)$' AND char_length(image) <= 2048)) AND (seo_title IS NULL OR char_length(btrim(seo_title)) BETWEEN 1 AND 70) AND (seo_description IS NULL OR char_length(btrim(seo_description)) BETWEEN 1 AND 160)) NOT VALID;
-- UPDATE on this table is granted per column.
GRANT UPDATE (image, seo_title, seo_description) ON shop_link_page TO bodhinox_app;
COMMIT;
