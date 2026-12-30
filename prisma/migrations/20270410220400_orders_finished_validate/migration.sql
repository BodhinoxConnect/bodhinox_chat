-- Validates what 20270410220100 added NOT VALID (all three columns are still empty; reads and writes go on). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE orders VALIDATE CONSTRAINT orders_cart_checkout_check;
ALTER TABLE orders VALIDATE CONSTRAINT orders_finished_check;
ALTER TABLE orders VALIDATE CONSTRAINT orders_finished_order_fkey;
COMMIT;
