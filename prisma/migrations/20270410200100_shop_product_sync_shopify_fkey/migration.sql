-- Backlog 333: a sync belongs to a connected Shopify store and goes with it (Shopify's shop/redact deletes the store).
-- Alone in its file: it briefly locks shopify_stores. Validated in 20270410200500.
-- If this fails (lock timeout): prisma migrate resolve --rolled-back 20270410200100_shop_product_sync_shopify_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_product_sync ADD CONSTRAINT shop_product_sync_shopify_fkey
  FOREIGN KEY (account_id, shopify_store_id) REFERENCES shopify_stores (account_id, id) ON DELETE CASCADE NOT VALID;
COMMIT;
