-- v1.4-b: a view goes with its product. Alone in its file: one transaction must never hold locks on two parent tables.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270221300050_shop_product_views_product_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete or merge locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE shop_products IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE shop_product_views ADD CONSTRAINT shop_product_views_product_fkey FOREIGN KEY (account_id, product_id)
  REFERENCES shop_products(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270221300100

COMMIT;
