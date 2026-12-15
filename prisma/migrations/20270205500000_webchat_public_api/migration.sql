SET LOCAL lock_timeout = '5s';
-- V1.2 website chat, wave 2 (public visitor API, server side). Additive:
-- - resolve_web_widget(key): the anonymous routes (/api/public/webchat/[key]/*) resolve a widget's
--   public key to its workspace and widget on the worker client, before any tenant is known. Only
--   enabled, non-deleted widgets resolve. Executable by bodhinox_worker only.
-- - A SELECT policy on web_widgets for the migration owner: web_widgets FORCEs row level security,
--   which binds the SECURITY DEFINER function's owner too (pattern 20261106100500_appointments_wiring).
-- - webhook_endpoints_channels_check accepts 'webchat' (an endpoint opts in from Settings while
--   WEBCHAT_ENABLED is on). Existing endpoints stay {whatsapp} and never receive website chat events.
CREATE FUNCTION resolve_web_widget(p_key text) RETURNS TABLE(account_id uuid, widget_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT w.account_id, w.id FROM web_widgets w WHERE w.public_key = p_key AND w.enabled AND w.deleted_at IS NULL
$$;
REVOKE ALL ON FUNCTION resolve_web_widget(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_web_widget(text) TO bodhinox_worker;

-- FORCE RLS binds the definer's owner (pattern 20261106100500_appointments_wiring).
DO $$ BEGIN EXECUTE format('CREATE POLICY webchat_migration_owner ON web_widgets FOR SELECT TO %I USING (true)', current_user); END $$; -- additive-exception: SELECT-only policy for the migration owner (a brief lock on a table nothing writes to yet)

-- Superset of 20261117070600_webhook_endpoint_channels (the only definition on main): adds 'webchat'
-- and a third slot only for the three distinct channels; everything the old check accepted still passes.
ALTER TABLE webhook_endpoints DROP CONSTRAINT webhook_endpoints_channels_check; -- additive-exception: re-added below in the same transaction as a superset (adds 'webchat')
ALTER TABLE webhook_endpoints ADD CONSTRAINT webhook_endpoints_channels_check
  CHECK (channels <@ ARRAY['whatsapp','instagram','webchat']::text[] AND (cardinality(channels) BETWEEN 1 AND 2
    OR (cardinality(channels) = 3 AND channels @> ARRAY['whatsapp','instagram','webchat']::text[]))) NOT VALID;
