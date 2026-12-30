-- Backlog 335: when the review request goes out, and whether buyers of Shopify and WooCommerce orders are asked too. Additive.
--   review_request_delay_days: 1 to 60 days after delivery, 3 as before.
--   review_store_orders_since: NULL = off. The moment an admin turned it on: only orders shipped after it are asked about,
--   so turning it on never reaches buyers of older orders. Both are read only while REVIEW_TOOLS_ENABLED is on.
-- Admins write them (column grant, existing policy). 20270410180200 validates the check.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270410180000_review_request_settings.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE commerce_settings
  ADD COLUMN review_request_delay_days smallint NOT NULL DEFAULT 3,
  ADD COLUMN review_store_orders_since timestamptz;
ALTER TABLE commerce_settings ADD CONSTRAINT commerce_settings_review_delay_check
  CHECK (review_request_delay_days BETWEEN 1 AND 60) NOT VALID;
GRANT UPDATE (review_request_delay_days, review_store_orders_since) ON commerce_settings TO bodhinox_app;
COMMIT;
