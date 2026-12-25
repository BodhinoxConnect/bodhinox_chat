-- fix-g (wave 30): Shopify stores connected before refunds/create was subscribed are subscribed again, once.
--
-- webhook_topics_version is the topic list a store was last subscribed to: 1 before refunds/create, 2 with it. The
-- column is needed because done jobs are purged by data retention, so a job's dedupe key alone does not mean "once".
-- The app role holds column grants on shopify_stores and gets none here: only the worker reads and writes it.
--
-- Shopify deletes a shop's subscriptions when the app is uninstalled, so shopify_stores_topics_reset puts the version back
-- to 1 whenever an install ends or a new one starts (a reinstall can arrive before, or without, its uninstall webhook).
-- A trigger because the app role saves the reinstall and may not write the column.
--
-- crm_shopify_stores_for_resubscribe lists the installed stores below a version across workspaces, for the worker's
-- scheduler. It reads through the owner's shopify_resolve_owner policy, like crm_resolve_shopify_store, and returns ids and the install time only.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shopify_stores ADD COLUMN webhook_topics_version smallint NOT NULL DEFAULT 1;

CREATE FUNCTION shopify_stores_topics_reset() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  NEW.webhook_topics_version := 1;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION shopify_stores_topics_reset() FROM PUBLIC;
-- additive-exception: one row per connected store, so the lock is brief (lock_timeout 5s), and the trigger only writes the new column
CREATE TRIGGER shopify_stores_topics_reset BEFORE UPDATE OF uninstalled_at, installed_at ON shopify_stores
  FOR EACH ROW WHEN (NEW.installed_at IS DISTINCT FROM OLD.installed_at OR (OLD.uninstalled_at IS NULL AND NEW.uninstalled_at IS NOT NULL))
  EXECUTE FUNCTION shopify_stores_topics_reset();

CREATE FUNCTION crm_shopify_stores_for_resubscribe(p_version int)
RETURNS TABLE(account_id uuid, store_id uuid, installed_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT s.account_id, s.id, s.installed_at FROM shopify_stores s
  WHERE s.uninstalled_at IS NULL AND s.access_token_enc IS NOT NULL AND s.webhook_topics_version < p_version
  ORDER BY s.installed_at, s.id LIMIT 500
$$;
REVOKE ALL ON FUNCTION crm_shopify_stores_for_resubscribe(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_shopify_stores_for_resubscribe(int) TO bodhinox_worker;
COMMIT;
