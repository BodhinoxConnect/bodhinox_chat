-- Backlog 340: a WhatsApp cart that the customer finished in the workspace's Shopify store. Additive.
--   cart_checkout      where the cart's one checkout link leads, fixed before the first send: a later change of the setting never gives a
--                      second link of the other kind.
--   finished_order_id  the store order it became (same workspace). It only links: nothing is paid or priced here.
--   finished_at        when that was. It stays when the link is removed (the store order erased), so the cart does not open again.
-- The worker writes all three (its existing UPDATE grant); members read them with the order and cannot write them.
-- 20270410220200 builds the unique index, 20270410220400 validates the checks and the key.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270410220100_orders_finished_in_store.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE orders
  ADD COLUMN cart_checkout text,
  ADD COLUMN finished_order_id uuid,
  ADD COLUMN finished_at timestamptz;
ALTER TABLE orders ADD CONSTRAINT orders_cart_checkout_check
  CHECK (cart_checkout IS NULL OR cart_checkout IN ('bodhinox','shopify')) NOT VALID;
ALTER TABLE orders ADD CONSTRAINT orders_finished_check
  CHECK (finished_order_id IS NULL OR (finished_at IS NOT NULL AND finished_order_id <> id)) NOT VALID;
ALTER TABLE orders ADD CONSTRAINT orders_finished_order_fkey FOREIGN KEY (account_id, finished_order_id)
  REFERENCES orders(account_id, id) ON DELETE SET NULL (finished_order_id) NOT VALID;
COMMIT;
