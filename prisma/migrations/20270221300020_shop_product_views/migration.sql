-- v1.4-b: the products a signed-in shop buyer looked at, kept 30 days (data.retention_sweep). Only while the store has browse
-- reminders on; a visitor who is not signed in is never recorded.
--
-- Worker only: staff never see anyone's browsing, so bodhinox_app has no grant. No unique key: a contact merge can only
--   leave harmless extra rows. cart_seen_at = the buyer had something in the cart then.
-- New, empty table, so plain indexes are fine. Its keys follow in 20270221300040 and 20270221300050.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270221300020_shop_product_views.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE shop_product_views (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL,
  product_id uuid NOT NULL,
  viewed_at timestamptz NOT NULL DEFAULT now(),
  cart_seen_at timestamptz
);
CREATE INDEX shop_product_views_contact_idx ON shop_product_views (account_id, contact_id, viewed_at DESC);
CREATE INDEX shop_product_views_viewed_idx ON shop_product_views (account_id, viewed_at);

ALTER TABLE shop_product_views ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_product_views FORCE ROW LEVEL SECURITY;
CREATE POLICY worker_all ON shop_product_views FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON shop_product_views TO bodhinox_worker;

COMMIT;
