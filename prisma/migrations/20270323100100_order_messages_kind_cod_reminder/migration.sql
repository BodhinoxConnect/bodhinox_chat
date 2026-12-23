-- v3.1-f: the one reminder of an unanswered cash-on-delivery question gets its own order message kind.
-- Superset of the kinds in 20261201002000 plus 'cod_reminder', NOT VALID here and validated in the next migration.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270323100100_order_messages_kind_cod_reminder.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE order_messages DROP CONSTRAINT order_messages_kind_check; -- additive-exception: re-added below as a superset
ALTER TABLE order_messages ADD CONSTRAINT order_messages_kind_check CHECK (kind IN ('checkout_link','payment_link','receipt',
  'dispatched','delivered','feedback','product_follow_up','repeat_purchase','cod_confirm','review_request','digital_delivery',
  'cod_reminder')) NOT VALID;
COMMIT;
