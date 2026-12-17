-- v1.4-d: validates the check added NOT VALID in 20270222300000.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270222300100_woocommerce_cod_confirm_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE woocommerce_stores VALIDATE CONSTRAINT woocommerce_stores_cod_declined_status_check;

COMMIT;
