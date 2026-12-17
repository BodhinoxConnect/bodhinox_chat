-- v1.4-d: cash on delivery confirmation for WooCommerce orders (behind WOOCOMMERCE_COD_CONFIRM_ENABLED; off, nothing reads these).
--
-- cod_confirm_enabled: this store's buyers are asked to confirm a cash on delivery order on WhatsApp.
-- cod_declined_status: the WooCommerce status an order gets when the buyer cancels; NULL = an order note only.
--
-- The app role has column grants on this table, so the new columns need their own (webhook_secret_enc stays unreadable).
-- The worker already reads the table, RLS is already forced and tenant_write already needs an admin.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270222300000_woocommerce_cod_confirm.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE woocommerce_stores ADD COLUMN cod_confirm_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE woocommerce_stores ADD COLUMN cod_declined_status text;
ALTER TABLE woocommerce_stores ADD CONSTRAINT woocommerce_stores_cod_declined_status_check
  CHECK (cod_declined_status IS NULL OR cod_declined_status IN ('on-hold','cancelled')) NOT VALID;
GRANT SELECT (cod_confirm_enabled, cod_declined_status), UPDATE (cod_confirm_enabled, cod_declined_status)
  ON woocommerce_stores TO bodhinox_app;

COMMIT;
