-- Backlog 307: validate the check added NOT VALID in 20270425100000_link_page_sharing. The columns are new, so every row passes.
-- VALIDATE lets row writes through.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270425100100_link_page_sharing_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_link_page VALIDATE CONSTRAINT shop_link_page_listing_check;
COMMIT;
