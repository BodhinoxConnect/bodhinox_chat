-- v1.2-a (Shopify and WooCommerce orders saved as orders). Additive.
--
-- Four columns on orders, NULL on every row that is not a store order:
--   external_number      the store's own order number, as the buyer sees it ("#1001")
--   external_store_id    the Shopify shop domain, or the WooCommerce store id (woocommerce_stores.id)
--   external_status      the store's own status word (Shopify financial_status, WooCommerce status)
--   external_updated_at  when the store last changed the order; an older delivery never overwrites newer content
--
-- Rows of these sources are written only by the worker, in the transaction that claims the store's webhook
-- (src/lib/integrations/external-orders.ts), and are never priced (priced_at stays NULL), so no stock, coupon,
-- tax or payment rule applies to them. The columns inherit the table's RLS and grants: the app role may update
-- only status and notes, so a browser can never write them. The check is validated in 20270213200100.
--
-- orders_status_guard() is re-created as a superset of 20261130050000_order_edits_split_shipments: staff (the app
-- role, or any transaction carrying app.user_id) cannot change the status of a store order; the store decides it.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE orders
  ADD COLUMN external_number text,
  ADD COLUMN external_store_id text,
  ADD COLUMN external_status text,
  ADD COLUMN external_updated_at timestamptz;
ALTER TABLE orders ADD CONSTRAINT orders_external_fields_check CHECK (
  (external_number IS NULL OR char_length(external_number) BETWEEN 1 AND 64)
  AND (external_store_id IS NULL OR char_length(external_store_id) BETWEEN 1 AND 255)
  AND (external_status IS NULL OR external_status ~ '^[a-z0-9_-]{1,40}$')) NOT VALID;

CREATE OR REPLACE FUNCTION orders_status_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.source IN ('shopify','woocommerce')
      AND (current_user = 'bodhinox_app' OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL) THEN
    RAISE EXCEPTION 'order_external_readonly' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_user = 'bodhinox_app' AND (NEW.status IN ('paid','payment_review','expired','partially_shipped')
      OR OLD.status IN ('payment_review','expired')) THEN
    RAISE EXCEPTION 'order_status_forbidden' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.priced_at IS NOT NULL AND NEW.status IN ('partially_shipped','dispatched','fulfilled')
      AND OLD.status NOT IN ('paid','partially_shipped','dispatched')
      AND NOT (NEW.payment_method = 'cod' AND OLD.status = 'confirmed') THEN
    RAISE EXCEPTION 'order_not_paid' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
COMMIT;
