-- left-c (cash-on-delivery question for on-hold WooCommerce orders, behind WOOCOMMERCE_COD_CONFIRM_ENABLED).
--
-- woocommerce_stores.cod_confirm_on_hold: true also asks the buyer about an order the shop puts on hold. Off for
--   every store until an admin turns it on; it acts only while cod_confirm_enabled is on too.
--
-- Additive: one column with a constant default (no table rewrite). The table's RLS covers it. The app role reads and
-- changes this table by column (never the webhook secret), so the new column is granted by name; the worker reads the table.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE woocommerce_stores ADD COLUMN IF NOT EXISTS cod_confirm_on_hold boolean NOT NULL DEFAULT false;
GRANT SELECT (cod_confirm_on_hold), UPDATE (cod_confirm_on_hold) ON woocommerce_stores TO bodhinox_app;

COMMIT;
