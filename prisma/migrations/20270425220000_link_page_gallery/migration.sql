-- Backlog 302: the link page's own gallery, behind LINK_PAGE_GALLERY_ENABLED: [{"id":"<media_objects.id>","alt":"..."|null}] in the
-- order the admin set. Additive; the empty default is stored in the catalogue, so no row is rewritten.
-- At most 24 files and 16 KiB. The check is NOT VALID here and validated in 20270425220100_link_page_gallery_validate.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270425220000_link_page_gallery.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_link_page ADD COLUMN gallery jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE shop_link_page ADD CONSTRAINT shop_link_page_gallery_check
  CHECK (CASE WHEN jsonb_typeof(gallery) = 'array' THEN jsonb_array_length(gallery) <= 24 AND octet_length(gallery::text) <= 16384 ELSE false END) NOT VALID;
-- UPDATE on this table is granted per column.
GRANT UPDATE (gallery) ON shop_link_page TO bodhinox_app;
COMMIT;
