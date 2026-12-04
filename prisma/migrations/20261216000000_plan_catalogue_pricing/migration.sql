-- Plan catalogue matches the pricing page, phase A.
--
-- 1. Display names: basic is "Starter", pro is "Growth" (ids unchanged). A new
--    plan 'scale' ("Scale") sits between pro and enterprise.
-- 2. Seven new limit keys, each a hard limit gated where the item is created
--    (src/lib/billing/limits.ts requireItemRoom): sequences, pipelines,
--    appointment_locations, custom_fields, whatsapp_forms, products (storefront
--    catalogue products, shop_products) and ai_agents. crm_plan_limit_keys and
--    crm_platform_usage_value are replaced with supersets; a missing key stays
--    unlimited, so no plan row is touched by adding them.
-- 3. New terms are published through crm_platform_publish_plan_version (never a
--    raw UPDATE of terms): basic and pro get version current+1 (whatever version
--    an admin has already published from the console), scale gets version 1.
--    Before publishing, any granting basic/pro subscription that is not pinned
--    yet is pinned to the version it resolves to now (as pinPlanVersion does in
--    src/lib/billing/subscriptions.ts), so no existing subscriber's terms change:
--    pinned subscriptions keep their version until an admin moves them.
-- 4. Add-on kinds extra_instagram_accounts, extra_staff and extra_storage (one
--    unit is one byte): the kind CHECK is replaced by a superset, and
--    add_ons.quantity becomes bigint (a 10 GB pack is 10737418240 bytes), up to
--    1 TiB for storage and 1,000,000 for every other kind, as before.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- Keys. Must equal LIMITS in src/lib/billing/entitlements-catalogue.ts (a unit test compares them).
CREATE OR REPLACE FUNCTION crm_plan_limit_keys() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
  SELECT ARRAY['seats','segments','lists','campaign_recipients','active_flows','active_automations',
    'ai_messages','monthly_active_contacts','storage_bytes','whatsapp_numbers','appointment_staff',
    'instagram_accounts','ai_tokens_monthly','contacts','integrations','messages_monthly',
    'sequences','pipelines','appointment_locations','custom_fields','whatsapp_forms','products','ai_agents']::text[]
$$;

-- Current usage of one limit for one workspace, counted the way the gates count
-- (src/lib/billing/usage.ts currentUsage, limits.ts countItems, integration-count.ts).
CREATE OR REPLACE FUNCTION crm_platform_usage_value(p_account uuid, p_key text) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_period text := to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM'); result bigint;
BEGIN
  CASE p_key
    WHEN 'seats' THEN
      SELECT (SELECT count(*) FROM account_memberships m WHERE m.account_id = p_account)
        + (SELECT count(*) FROM account_invitations i WHERE i.account_id = p_account AND i.accepted_at IS NULL AND i.expires_at > now())
        INTO result;
    WHEN 'segments' THEN SELECT count(*) INTO result FROM segments s WHERE s.account_id = p_account AND s.archived_at IS NULL;
    WHEN 'lists' THEN SELECT count(*) INTO result FROM contact_lists l WHERE l.account_id = p_account AND l.archived_at IS NULL;
    WHEN 'active_flows' THEN SELECT count(*) INTO result FROM flows f WHERE f.account_id = p_account
      AND (f.status = 'active' OR (f.status = 'draft' AND cardinality(f.test_numbers) > 0));
    WHEN 'active_automations' THEN SELECT count(*) INTO result FROM automations a WHERE a.account_id = p_account AND a.is_active;
    WHEN 'ai_messages' THEN SELECT COALESCE(max(u.value), 0) INTO result FROM usage_counters u
      WHERE u.account_id = p_account AND u.metric = 'ai_messages' AND u.period = v_period;
    WHEN 'ai_tokens_monthly' THEN SELECT COALESCE(max(u.value), 0) INTO result FROM usage_counters u
      WHERE u.account_id = p_account AND u.metric = 'ai_tokens' AND u.period = v_period;
    WHEN 'storage_bytes' THEN SELECT COALESCE(sum(o.byte_size), 0) INTO result FROM media_objects o
      WHERE o.account_id = p_account AND o.deleted_at IS NULL
        AND NOT (o.bucket = 'chat-media' AND o.object_key LIKE 'account-' || o.account_id::text || '/inbound/%');
    WHEN 'whatsapp_numbers' THEN SELECT count(*) INTO result FROM whatsapp_config w WHERE w.account_id = p_account
      AND NOT (w.status = 'disconnected' AND w.access_token = '');
    WHEN 'appointment_staff' THEN SELECT count(*) INTO result FROM appointment_staff st WHERE st.account_id = p_account AND st.archived_at IS NULL;
    WHEN 'instagram_accounts' THEN SELECT count(*) INTO result FROM instagram_accounts ia WHERE ia.account_id = p_account AND ia.status <> 'disconnected';
    WHEN 'contacts' THEN SELECT count(*) INTO result FROM contacts c WHERE c.account_id = p_account;
    WHEN 'integrations' THEN SELECT
        (SELECT count(*) FROM payment_providers x WHERE x.account_id = p_account)
      + (SELECT count(*) FROM shopify_stores x WHERE x.account_id = p_account AND x.uninstalled_at IS NULL)
      + (SELECT count(*) FROM woocommerce_stores x WHERE x.account_id = p_account)
      + (SELECT count(*) FROM meeting_connections x WHERE x.account_id = p_account AND x.status <> 'disconnected')
      + (SELECT count(*) FROM courier_connections x WHERE x.account_id = p_account AND x.status <> 'disconnected')
      + (SELECT count(*) FROM meta_ad_connections x WHERE x.account_id = p_account AND x.status <> 'disconnected')
      INTO result;
    WHEN 'sequences' THEN SELECT count(*) INTO result FROM sequences q WHERE q.account_id = p_account AND q.status <> 'archived';
    WHEN 'pipelines' THEN SELECT count(*) INTO result FROM pipelines p WHERE p.account_id = p_account;
    WHEN 'appointment_locations' THEN SELECT count(*) INTO result FROM appointment_locations al
      WHERE al.account_id = p_account AND al.archived_at IS NULL;
    WHEN 'custom_fields' THEN SELECT count(*) INTO result FROM custom_fields cf WHERE cf.account_id = p_account;
    WHEN 'whatsapp_forms' THEN SELECT count(*) INTO result FROM whatsapp_forms wf WHERE wf.account_id = p_account;
    WHEN 'products' THEN SELECT count(*) INTO result FROM shop_products sp WHERE sp.account_id = p_account AND sp.status <> 'archived';
    WHEN 'ai_agents' THEN SELECT count(*) INTO result FROM ai_agents ag WHERE ag.account_id = p_account;
    ELSE result := NULL; -- campaign_recipients (per campaign), monthly_active_contacts and messages_monthly (monthly, not counted here)
  END CASE;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION crm_platform_usage_value(uuid, text) FROM PUBLIC;

-- FORCE RLS applies to the definer too: owner SELECT policies on the tables the
-- new usage keys read, created only where the migration owner has none yet.
DO $$ DECLARE t text; BEGIN -- additive-exception: read-only owner policies for the platform usage definer, as in 20261112100100_plan_versions
  FOREACH t IN ARRAY ARRAY['sequences','pipelines','appointment_locations','custom_fields','whatsapp_forms','shop_products','ai_agents'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = t
        AND current_user::name = ANY(p.roles) AND p.cmd IN ('SELECT','ALL')) THEN
      EXECUTE format('CREATE POLICY platform_owner_read ON %I FOR SELECT TO %I USING (true)', t, current_user);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Catalogue: names and the new 'scale' plan (terms published below).
UPDATE plans SET name = 'Starter' WHERE id = 'basic';
UPDATE plans SET name = 'Growth' WHERE id = 'pro';
UPDATE plans SET sort = 4 WHERE id = 'enterprise' AND sort <= 3;
INSERT INTO plans(id, name, sort) VALUES ('scale', 'Scale', 3) ON CONFLICT (id) DO NOTHING;

-- Granting basic/pro subscriptions not pinned yet keep the terms they resolve to now.
UPDATE account_subscriptions s SET plan_version_id = v.id
  FROM plans p JOIN plan_versions v ON v.plan_id = p.id AND v.version = p.current_version
  WHERE p.id = s.plan_id AND s.plan_id IN ('basic','pro') AND s.plan_version_id IS NULL
    AND s.status NOT IN ('suspended','cancelled','incomplete');

-- Publish current+1 of basic and pro (every key not listed keeps the live value) and version 1 of scale.
DO $$
DECLARE
  item record; cur plans%ROWTYPE; v_features jsonb; v_limits jsonb;
  all_features jsonb := (SELECT jsonb_object_agg(k, true) FROM unnest(crm_plan_feature_keys()) k);
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('basic', '{"click_tracking": true}'::jsonb, '{"seats": 3, "whatsapp_numbers": 1, "instagram_accounts": 1, "contacts": 25000,
      "campaign_recipients": 10000, "segments": 5, "lists": 10, "active_flows": 5, "active_automations": 10, "sequences": 2,
      "ai_messages": 500, "ai_agents": 1, "pipelines": 1, "appointment_staff": 2, "appointment_locations": 1,
      "storage_bytes": 2147483648, "custom_fields": 20, "whatsapp_forms": 2, "products": 100}'::jsonb),
    ('pro', '{}'::jsonb, '{"seats": 8, "whatsapp_numbers": 2, "instagram_accounts": 2, "contacts": 100000,
      "campaign_recipients": 100000, "segments": 25, "lists": 50, "active_flows": 25, "active_automations": 50, "sequences": 15,
      "ai_messages": 3000, "ai_agents": 3, "pipelines": 5, "appointment_staff": 10, "appointment_locations": 3,
      "storage_bytes": 10737418240, "custom_fields": 100, "whatsapp_forms": null, "products": 2000}'::jsonb),
    ('scale', NULL, '{"seats": 20, "whatsapp_numbers": 5, "instagram_accounts": 5, "contacts": 500000,
      "campaign_recipients": null, "segments": null, "lists": null, "active_flows": 100, "active_automations": null, "sequences": null,
      "ai_messages": 10000, "ai_agents": 10, "pipelines": null, "appointment_staff": 30, "appointment_locations": 10,
      "storage_bytes": 53687091200, "custom_fields": null, "whatsapp_forms": null, "products": null}'::jsonb)
  ) AS v(id, features, limits) LOOP
    SELECT * INTO cur FROM plans WHERE id = item.id FOR UPDATE;
    -- scale: every feature on; basic/pro: the live features plus the listed ones.
    v_features := CASE WHEN item.features IS NULL THEN all_features ELSE cur.features || item.features END;
    v_limits := cur.limits || item.limits;
    PERFORM crm_platform_publish_plan_version(item.id, v_features, v_limits,
      'Pricing page catalogue (migration 20261216000000_plan_catalogue_pricing)', 'migration@bodhinox.invalid',
      crm_platform_plan_hash(item.id, cur.current_version, v_features, v_limits));
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Add-on kinds and storage quantities.
ALTER TABLE add_ons DROP CONSTRAINT add_ons_kind_check; -- additive-exception: replaced below by a superset
ALTER TABLE add_ons ADD CONSTRAINT add_ons_kind_check CHECK (kind IN ('extra_seats','ai_messages','extra_numbers',
  'extra_instagram_accounts','extra_staff','extra_storage')) NOT VALID;
ALTER TABLE add_ons VALIDATE CONSTRAINT add_ons_kind_check;
ALTER TABLE add_ons DROP CONSTRAINT add_ons_quantity_check; -- additive-exception: replaced below by a superset (storage up to 1 TiB)
ALTER TABLE add_ons ALTER COLUMN quantity TYPE bigint; -- additive-exception: widening int to bigint keeps every value; add_ons is a small table
ALTER TABLE add_ons ADD CONSTRAINT add_ons_quantity_check CHECK (quantity > 0
  AND (quantity <= 1000000 OR (kind = 'extra_storage' AND quantity <= 1099511627776))) NOT VALID;
ALTER TABLE add_ons VALIDATE CONSTRAINT add_ons_quantity_check;
