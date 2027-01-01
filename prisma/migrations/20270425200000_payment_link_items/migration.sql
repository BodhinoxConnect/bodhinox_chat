-- Backlog 332: the item lines of a payment request, [{name, quantity, unit_amount_minor}] (src/lib/payments/link-items.ts); amount_minor is
-- their sum. NULL: a link without lines, as every link before. Written once, with the link, only while PAYMENT_REQUEST_ITEMS_ENABLED is on.
-- The table's row policies and grants already cover it: agents and above read and insert, the app role cannot change it.
-- Additive: no default, no table rewrite; the check is NOT VALID, validated in 20270425200100. Rollback: unset the switch; the column can stay.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270425200000_payment_link_items.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE payment_links ADD COLUMN items jsonb;
ALTER TABLE payment_links ADD CONSTRAINT payment_links_items_check CHECK (items IS NULL OR CASE WHEN jsonb_typeof(items) = 'array'
  THEN jsonb_array_length(items) BETWEEN 1 AND 20 AND octet_length(items::text) <= 16000 ELSE false END) NOT VALID;

COMMIT;
