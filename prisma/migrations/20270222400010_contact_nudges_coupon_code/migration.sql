-- v1.4-j: the single-use code a win-back message carries, kept on its nudge so a retry sends the same code.
-- Additive: a nullable column (no rewrite); the check is validated in 20270222400100. Alone in its file: one table per
--   transaction. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270222400010_contact_nudges_coupon_code.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE contact_nudges ADD COLUMN coupon_code text;
ALTER TABLE contact_nudges ADD CONSTRAINT contact_nudges_coupon_code_check
  CHECK (coupon_code IS NULL OR coupon_code ~ '^[A-Z0-9_-]{3,32}$') NOT VALID;

COMMIT;
