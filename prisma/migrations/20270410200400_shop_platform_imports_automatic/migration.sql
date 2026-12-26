-- Backlog 333: runs the sync starts are rows of shop_platform_imports too, so "one import per workspace" covers both.
--   trigger  'manual' (as every row before this migration) or 'automatic'
--   sync_id  the sync of an automatic run; the run goes with it, so a disconnected store never leaves a run that blocks the workspace
--   since    an automatic run reads only what changed after this; empty: everything
-- An automatic WooCommerce run keeps no copy of the key: it reads it from shop_product_sync for each page. The old check (a WooCommerce
-- run holds its key until it ends) now covers manual runs only. Automatic runs are deleted after 14 days (data-retention.ts).
--
-- A run works in passes of about 30 seconds, each its own job, so product_sync_stale_runs() looks for any open job that names the run in
-- its payload. It lists automatic runs without one, so that the scheduler can end them. It returns ids only.
-- If this fails (lock timeout): prisma migrate resolve --rolled-back 20270410200400_shop_platform_imports_automatic, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shop_platform_imports
  ADD COLUMN trigger text NOT NULL DEFAULT 'manual',
  ADD COLUMN sync_id uuid,
  ADD COLUMN since timestamptz;
ALTER TABLE shop_platform_imports DROP CONSTRAINT shop_platform_imports_check; -- additive-exception: replaced below by a wider check
ALTER TABLE shop_platform_imports
  ADD CONSTRAINT shop_platform_imports_trigger_check CHECK (trigger IN ('manual', 'automatic') AND (trigger = 'automatic') = (sync_id IS NOT NULL)) NOT VALID,
  ADD CONSTRAINT shop_platform_imports_key_check CHECK (platform <> 'woocommerce' OR status NOT IN ('queued', 'running')
    OR trigger = 'automatic' OR credentials_enc IS NOT NULL) NOT VALID;
ALTER TABLE shop_platform_imports ADD CONSTRAINT shop_platform_imports_sync_fkey
  FOREIGN KEY (account_id, sync_id) REFERENCES shop_product_sync (account_id, id) ON DELETE CASCADE NOT VALID;

GRANT SELECT (trigger, sync_id, since) ON shop_platform_imports TO bodhinox_app;
GRANT DELETE ON shop_platform_imports TO bodhinox_worker;
CREATE POLICY product_sync_migration_owner ON shop_platform_imports FOR SELECT TO CURRENT_USER USING (true); -- additive-exception: a small table, one row per import

CREATE FUNCTION product_sync_stale_runs() RETURNS TABLE(account_id uuid, run_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT i.account_id, i.id FROM shop_platform_imports i
  WHERE i.trigger = 'automatic' AND i.status IN ('queued', 'running') AND i.created_at < now() - interval '15 minutes'
    AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.type = 'commerce.platform_import' AND j.tenant_id = i.account_id
      AND j.payload->>'importId' = i.id::text AND j.status IN ('pending', 'running'))
  LIMIT 200
$$;
REVOKE ALL ON FUNCTION product_sync_stale_runs() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION product_sync_stale_runs() TO bodhinox_worker;
COMMIT;
