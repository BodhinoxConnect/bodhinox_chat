-- Backlog 302: validate the check added NOT VALID in 20270425220000_link_page_gallery. The column is new, so every row passes.
-- VALIDATE lets row writes through.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270425220100_link_page_gallery_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_link_page VALIDATE CONSTRAINT shop_link_page_gallery_check;
COMMIT;
