-- Store builder: the worker publishes a planned design (shop_publish_plans). It may change only what publishing changes, in the
-- account its transaction is set to; the handle, access mode, phone and draft stay out of its reach. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- additive-exception: one more policy for the worker role; nothing the app role can do changes
CREATE POLICY worker_publish ON shop_storefronts FOR UPDATE TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT UPDATE (template, theme, document, version, published_at, updated_at) ON shop_storefronts TO bodhinox_worker;
COMMIT;
