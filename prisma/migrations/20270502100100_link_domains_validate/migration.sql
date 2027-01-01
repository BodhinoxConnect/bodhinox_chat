-- Backlog 87: validate the check added NOT VALID in 20270502100000_link_domains. The column is new, so every row passes.
-- VALIDATE lets row writes through.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270502100100_link_domains_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_domains VALIDATE CONSTRAINT shop_domains_purpose_check;
COMMIT;
