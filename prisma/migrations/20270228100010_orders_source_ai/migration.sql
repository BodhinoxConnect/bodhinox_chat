-- v1.5-g: an order the AI agent took has source 'ai'. A superset of the list 20261107100500 set (the only definition on main
-- when this was written), re-added NOT VALID and validated in 20270228100110.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270228100010_orders_source_ai, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE orders DROP CONSTRAINT orders_source_check; -- additive-exception: replaced by a wider list in the next statement
ALTER TABLE orders ADD CONSTRAINT orders_source_check
  CHECK (source IN ('whatsapp','shopify','woocommerce','manual','storefront','ai')) NOT VALID;
COMMIT;
