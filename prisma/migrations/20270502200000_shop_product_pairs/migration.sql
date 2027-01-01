-- Backlog 357: how many paid orders of the last 180 days held two products of the shop together, counted every night
-- (commerce.product_pairs). Inert while PRODUCT_PICKS_ENABLED is off.
--
-- A row with suggested_id = product_id holds in how many orders the product itself was: the best sellers.
-- No contact and no order here, so nothing to erase. No key to shop_products on purpose: every reader joins the live product, and
--   the next night leaves a deleted one out.
-- Agents read, only the worker writes. New, empty table, so plain checks and indexes are fine.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270502200000_shop_product_pairs.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE shop_product_pairs (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  product_id uuid NOT NULL,
  suggested_id uuid NOT NULL,
  orders integer NOT NULL CHECK (orders > 0),
  counted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, product_id, suggested_id)
);
CREATE INDEX shop_product_pairs_best_idx ON shop_product_pairs (account_id, orders DESC) WHERE suggested_id = product_id;

ALTER TABLE shop_product_pairs ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_product_pairs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON shop_product_pairs FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY worker_write ON shop_product_pairs FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON shop_product_pairs TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON shop_product_pairs TO bodhinox_worker;

COMMIT;
