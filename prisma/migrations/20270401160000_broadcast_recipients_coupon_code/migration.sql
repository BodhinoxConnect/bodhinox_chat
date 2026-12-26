-- Backlog 341: the one-time discount code this person gets in a campaign, saved before the message goes out so that a retry,
--   a resume or an unclear send uses the same code. NULL = none made (yet).
-- Additive: a nullable column (no rewrite); the check is validated in 20270401160100. Alone in its file: one busy table per
--   transaction. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270401160000_broadcast_recipients_coupon_code.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_recipients ADD COLUMN coupon_code text;
ALTER TABLE broadcast_recipients ADD CONSTRAINT broadcast_recipients_coupon_code_check
  CHECK (coupon_code IS NULL OR coupon_code ~ '^[A-Z0-9_-]{3,32}$') NOT VALID;

COMMIT;
