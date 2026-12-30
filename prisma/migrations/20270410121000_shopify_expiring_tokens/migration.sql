-- B02 part 0: Shopify access tokens that expire and are renewed (SHOPIFY_EXPIRING_TOKENS_ENABLED, src/lib/integrations/shopify/store.ts).
--
-- A store without access_token_expires_at has a lasting token, as every store before this migration.
--   refresh_token_enc           the renewal token, encrypted like access_token_enc. Worker reads it, the app role only writes it.
--   access_token_expires_at     about an hour after each renewal
--   refresh_token_expires_at    90 days after each renewal; the worker renews an idle store before that
--   token_exchange_started_at   set before a lasting token is exchanged and cleared when the answer is saved: Shopify ends the old
--                               token, so an exchange whose answer was lost is asked for again, whatever the switch says
--   reconnect_required_at       Shopify refused the renewal: an admin has to connect the store again. The only new column members can read.
--
-- shopify_stores_token_reset: whoever replaces or clears the access token without a new renewal token (a disconnect, a lasting token,
-- or the release before this one during a deploy or rollback) also clears the old renewal token, which belongs to the old access token.
--
-- crm_shopify_stores_for_token_upkeep lists, across workspaces, the stores the worker's scheduler has to look after. It reads through
-- the owner's shopify_resolve_owner policy, like crm_resolve_shopify_store, and returns ids only.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shopify_stores
  ADD COLUMN refresh_token_enc text CHECK (char_length(refresh_token_enc) <= 4096),
  ADD COLUMN access_token_expires_at timestamptz,
  ADD COLUMN refresh_token_expires_at timestamptz,
  ADD COLUMN token_exchange_started_at timestamptz,
  ADD COLUMN reconnect_required_at timestamptz;

GRANT SELECT (reconnect_required_at) ON shopify_stores TO bodhinox_app;
GRANT INSERT (refresh_token_enc, access_token_expires_at, refresh_token_expires_at),
  UPDATE (refresh_token_enc, access_token_expires_at, refresh_token_expires_at) ON shopify_stores TO bodhinox_app;

CREATE FUNCTION shopify_stores_token_reset() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  NEW.token_exchange_started_at := NULL;
  NEW.reconnect_required_at := NULL;
  IF NEW.refresh_token_enc IS NOT DISTINCT FROM OLD.refresh_token_enc THEN
    NEW.refresh_token_enc := NULL;
    NEW.access_token_expires_at := NULL;
    NEW.refresh_token_expires_at := NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION shopify_stores_token_reset() FROM PUBLIC;
-- additive-exception: one row per connected store, so the lock is brief (lock_timeout 5s), and the trigger only writes the new columns
CREATE TRIGGER shopify_stores_token_reset BEFORE UPDATE OF access_token_enc ON shopify_stores
  FOR EACH ROW WHEN (NEW.access_token_enc IS DISTINCT FROM OLD.access_token_enc)
  EXECUTE FUNCTION shopify_stores_token_reset();

CREATE FUNCTION crm_shopify_stores_for_token_upkeep(p_exchange boolean)
RETURNS TABLE(account_id uuid, store_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT s.account_id, s.id FROM shopify_stores s
  WHERE s.uninstalled_at IS NULL AND s.access_token_enc IS NOT NULL AND s.reconnect_required_at IS NULL
    AND (s.token_exchange_started_at IS NOT NULL
      OR s.refresh_token_expires_at < now() + interval '30 days'
      OR (p_exchange AND s.access_token_expires_at IS NULL))
  ORDER BY s.refresh_token_expires_at NULLS LAST, s.id LIMIT 500
$$;
REVOKE ALL ON FUNCTION crm_shopify_stores_for_token_upkeep(boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_shopify_stores_for_token_upkeep(boolean) TO bodhinox_worker;
COMMIT;
