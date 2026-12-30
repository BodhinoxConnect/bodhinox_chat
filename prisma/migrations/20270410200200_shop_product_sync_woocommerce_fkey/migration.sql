-- Backlog 333: disconnecting a WooCommerce store deletes its row, and with it the sync and the stored key, in one transaction.
-- Alone in its file: it briefly locks woocommerce_stores. Validated in 20270410200500.
-- If this fails (lock timeout): prisma migrate resolve --rolled-back 20270410200200_shop_product_sync_woocommerce_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_product_sync ADD CONSTRAINT shop_product_sync_woo_fkey
  FOREIGN KEY (account_id, woo_store_id) REFERENCES woocommerce_stores (account_id, id) ON DELETE CASCADE NOT VALID;
COMMIT;
