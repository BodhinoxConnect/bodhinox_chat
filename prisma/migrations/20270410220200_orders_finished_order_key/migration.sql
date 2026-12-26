-- Backlog 340: one store order finishes at most one WhatsApp cart. Also serves the foreign key of 20270410220100.
--
-- Built CONCURRENTLY; a single statement on purpose. If a deploy is interrupted mid-build, drop the INVALID index
-- (DROP INDEX CONCURRENTLY orders_finished_order_key) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270410220200_orders_finished_order_key) before re-running.
CREATE UNIQUE INDEX CONCURRENTLY orders_finished_order_key ON orders (account_id, finished_order_id) WHERE finished_order_id IS NOT NULL;
