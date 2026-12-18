-- v1.5-g: validate orders_source_check as 20270228100010 re-added it (every stored source is in the old, smaller list).
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270228100110_orders_source_ai_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE orders VALIDATE CONSTRAINT orders_source_check;
COMMIT;
