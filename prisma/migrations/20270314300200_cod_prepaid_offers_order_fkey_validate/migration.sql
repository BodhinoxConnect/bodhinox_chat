-- ie-f: validates the key added NOT VALID in 20270314300100. The table is new, so there is next to nothing to check, and row writes go on
-- meanwhile.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270314300200_cod_prepaid_offers_order_fkey_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE cod_prepaid_offers VALIDATE CONSTRAINT cod_prepaid_offers_order_fkey;
COMMIT;
