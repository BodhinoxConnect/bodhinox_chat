-- fix-g (wave 30): Shopify stores connected before refunds/create was subscribed are subscribed again, once.
--
-- webhook_topics_version is the topic list a store was last subscribed to: 1 before refunds/create, 2 with it. The
-- column is needed because done jobs are purged by data retention, so a job's dedupe key alone does not mean "once".
-- The app role holds column grants on shopify_stores and gets none here: only the worker reads and writes it.
--
-- crm_shopify_stores_for_resubscribe lists the installed stores below a version across workspaces, for the worker's
-- scheduler. It reads through the owner's shopify_resolve_owner policy, like crm_resolve_shopify_store, and returns ids only.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shopify_stores ADD COLUMN webhook_topics_version smallint NOT NULL DEFAULT 1;

CREATE FUNCTION crm_shopify_stores_for_resubscribe(p_version int)
RETURNS TABLE(account_id uuid, store_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT s.account_id, s.id FROM shopify_stores s
  WHERE s.uninstalled_at IS NULL AND s.access_token_enc IS NOT NULL AND s.webhook_topics_version < p_version
  ORDER BY s.installed_at, s.id LIMIT 500
$$;
REVOKE ALL ON FUNCTION crm_shopify_stores_for_resubscribe(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_shopify_stores_for_resubscribe(int) TO bodhinox_worker;
COMMIT;
