-- Backlog 304: validates the check of 20270428300000. VALIDATE CONSTRAINT holds SHARE UPDATE EXCLUSIVE, so reads and writes continue.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270428300100_shop_product_texts_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_products VALIDATE CONSTRAINT shop_products_page_texts_check;
COMMIT;
