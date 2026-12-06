-- AI credits and the knowledge base size limit (docs/billing-limits.md).
--
-- 1. AI credits. The plan key stays ai_messages ("AI credits"). Usage is metered
--    in quarter credits under a new metric, ai_credit_quarters: an AI reply is 4,
--    a helper action (summary, suggested reply, writer, ...) is 1, so four helper
--    actions are one credit with no fractions stored. This month's (and every
--    earlier month's) ai_messages counters are copied over x4, so a workspace keeps
--    exactly the usage it had. The old ai_messages rows stay as history.
-- 2. AI packs last 90 days and are spent down. add_ons.used_quarters records what a
--    pack has given. Plan credits are used first each IST month; only usage beyond
--    them draws from packs, oldest-expiring first (billing_draw_ai_packs). A pack's
--    unused credits carry across months until it expires, then lapse.
--    billing_reserve_ai_credits / billing_settle_ai_credits wrap the existing ledger
--    functions under the same per-workspace advisory lock, so two calls cannot both
--    spend the last credit and a replayed source event meters once. Packs active at
--    deploy keep their end date (the end of this IST month) and start with nothing
--    used: at least what the old rule gave them. Rows activated from now on end 90
--    days after purchase (src/lib/billing/addons.ts activateAddon).
-- 3. Knowledge base size. ai_knowledge_sources.byte_size: an uploaded file's size,
--    or the UTF-8 bytes of a source's stored text. Backfilled from the stored text
--    (uploaded files are not kept, so their extracted text is the best measure
--    there is). New hard limit key knowledge_base_bytes counts every source plus
--    documents added without a source; crm_plan_limit_keys and
--    crm_platform_usage_value are replaced with supersets.
-- 4. Plan versions current+1 of basic (25 MB), pro (250 MB) and scale (1 GB) are
--    published through crm_platform_publish_plan_version, after pinning every
--    granting basic/pro/scale subscription not pinned yet to the version it
--    resolves to now (as 20261216000000_plan_catalogue_pricing did), so no existing
--    subscriber's terms change. free and enterprise are untouched.
-- Tenancy: the new functions are SECURITY INVOKER and take the workspace from
-- app_account_id(), except the two pack helpers, which are SECURITY DEFINER (pack
-- rows are admin-only for the app role) and touch only app_account_id()'s rows.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- Owner policies (FORCE RLS applies to the migration owner and the definers):
-- created only where the owner has none for that command yet.
DO $$ DECLARE p record; BEGIN -- additive-exception: owner-only policies for the backfill and the definer functions, as in 20261216000000_plan_catalogue_pricing
  FOR p IN SELECT * FROM (VALUES ('usage_counters', 'INSERT'), ('add_ons', 'UPDATE'), ('ai_knowledge_sources', 'SELECT'),
      ('ai_knowledge_sources', 'UPDATE'), ('ai_knowledge_documents', 'SELECT')) AS v(t, cmd) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies x WHERE x.schemaname = 'public' AND x.tablename = p.t
        AND current_user::name = ANY(x.roles) AND x.cmd IN (p.cmd, 'ALL')) THEN
      EXECUTE format('CREATE POLICY %I ON %I FOR %s TO %I %s', 'ai_credits_owner_' || lower(p.cmd), p.t, p.cmd, current_user,
        CASE p.cmd WHEN 'INSERT' THEN 'WITH CHECK (true)' WHEN 'UPDATE' THEN 'USING (true) WITH CHECK (true)' ELSE 'USING (true)' END);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 1. Quarter-credit metric.
ALTER TABLE usage_counters DROP CONSTRAINT usage_counters_metric_check; -- additive-exception: replaced below by a superset
ALTER TABLE usage_counters ADD CONSTRAINT usage_counters_metric_check
  CHECK (metric IN ('ai_messages','monthly_active_contacts','storage_bytes','ai_tokens','ai_credit_quarters')) NOT VALID;
ALTER TABLE usage_counters VALIDATE CONSTRAINT usage_counters_metric_check;
ALTER TABLE usage_events DROP CONSTRAINT usage_events_metric_check; -- additive-exception: replaced below by a superset
ALTER TABLE usage_events ADD CONSTRAINT usage_events_metric_check
  CHECK (metric IN ('ai_messages','ai_tokens','ai_credit_quarters')) NOT VALID;
ALTER TABLE usage_events VALIDATE CONSTRAINT usage_events_metric_check;

-- Every AI message counted so far was a reply: 4 quarter credits each.
INSERT INTO usage_counters(account_id, metric, period, value)
  SELECT u.account_id, 'ai_credit_quarters', u.period, u.value * 4 FROM usage_counters u
  WHERE u.metric = 'ai_messages' AND u.value > 0
  ON CONFLICT (account_id, metric, period) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Pack spend-down.
ALTER TABLE add_ons ADD COLUMN used_quarters bigint NOT NULL DEFAULT 0;
ALTER TABLE add_ons ADD CONSTRAINT add_ons_used_quarters_check CHECK (used_quarters >= 0
  AND (used_quarters = 0 OR kind = 'ai_messages') AND used_quarters <= quantity * 4) NOT VALID;
ALTER TABLE add_ons VALIDATE CONSTRAINT add_ons_used_quarters_check;

-- Unspent quarter credits of this workspace's live AI packs.
CREATE FUNCTION billing_ai_pack_quarters() RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT COALESCE(sum(a.quantity * 4 - a.used_quarters), 0)::bigint FROM add_ons a
  WHERE a.account_id = app_account_id() AND a.kind = 'ai_messages' AND a.status = 'active'
    AND a.starts_at <= now() AND a.ends_at > now()
$$;

-- Spends p_quarters from this workspace's live AI packs, oldest-expiring first.
-- Returns what was spent (less than asked when the packs run dry).
CREATE FUNCTION billing_draw_ai_packs(p_quarters bigint) RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE account uuid := app_account_id(); left_to bigint := GREATEST(COALESCE(p_quarters, 0), 0); pack record; take bigint; spent bigint := 0;
BEGIN
  IF account IS NULL THEN RAISE EXCEPTION 'tenant scope required'; END IF;
  FOR pack IN SELECT a.id, a.quantity * 4 - a.used_quarters AS available FROM add_ons a
      WHERE a.account_id = account AND a.kind = 'ai_messages' AND a.status = 'active'
        AND a.starts_at <= now() AND a.ends_at > now() AND a.used_quarters < a.quantity * 4
      ORDER BY a.ends_at, a.created_at, a.id FOR UPDATE LOOP
    EXIT WHEN left_to <= 0;
    take := LEAST(left_to, pack.available);
    UPDATE add_ons SET used_quarters = used_quarters + take WHERE id = pack.id;
    left_to := left_to - take;
    spent := spent + take;
  END LOOP;
  RETURN spent;
END $$;

-- Reserve p_qty quarter credits for one source event against the plan's monthly
-- quarters (p_plan) plus unspent pack quarters: used + live holds + p_qty may not
-- pass max(used, p_plan) + packs. Same results as billing_reserve_usage.
CREATE FUNCTION billing_reserve_ai_credits(p_source_key text, p_qty bigint, p_plan bigint)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE account uuid := app_account_id(); used bigint;
BEGIN
  IF account IS NULL THEN RAISE EXCEPTION 'tenant scope required'; END IF;
  IF p_plan IS NULL OR p_plan < 0 THEN RAISE EXCEPTION 'plan credits must not be negative'; END IF;
  -- The lock billing_reserve_usage takes too (re-entrant): settles wait for it, so the reads below agree.
  PERFORM pg_advisory_xact_lock(hashtext(account::text || ':ai_credit_quarters'));
  SELECT COALESCE(max(u.value), 0) INTO used FROM usage_counters u
    WHERE u.account_id = account AND u.metric = 'ai_credit_quarters' AND u.period = to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM');
  RETURN billing_reserve_usage('ai_credit_quarters', p_source_key, p_qty, GREATEST(used, p_plan) + billing_ai_pack_quarters());
END $$;

-- Settles a credit reservation once and draws what this call took beyond the
-- plan's monthly quarters (p_plan) from the packs. False when already settled.
CREATE FUNCTION billing_settle_ai_credits(p_source_key text, p_actual bigint, p_plan bigint)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE account uuid := app_account_id(); before bigint; after bigint;
BEGIN
  IF account IS NULL THEN RAISE EXCEPTION 'tenant scope required'; END IF;
  IF p_plan IS NULL OR p_plan < 0 THEN RAISE EXCEPTION 'plan credits must not be negative'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext(account::text || ':ai_credit_quarters'));
  SELECT COALESCE(max(u.value), 0) INTO before FROM usage_counters u
    WHERE u.account_id = account AND u.metric = 'ai_credit_quarters' AND u.period = to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM');
  IF NOT billing_settle_usage('ai_credit_quarters', p_source_key, p_actual) THEN RETURN false; END IF;
  IF p_actual > 0 THEN
    after := before + p_actual;
    PERFORM billing_draw_ai_packs(GREATEST(after - p_plan, 0) - GREATEST(before - p_plan, 0));
  END IF;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION billing_ai_pack_quarters() FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_draw_ai_packs(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_reserve_ai_credits(text, bigint, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_settle_ai_credits(text, bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_ai_pack_quarters(), billing_draw_ai_packs(bigint), billing_reserve_ai_credits(text, bigint, bigint),
  billing_settle_ai_credits(text, bigint, bigint) TO bodhinox_app, bodhinox_worker;

-- ---------------------------------------------------------------------------
-- 3. Knowledge base size.
ALTER TABLE ai_knowledge_sources ADD COLUMN byte_size bigint NOT NULL DEFAULT 0;
ALTER TABLE ai_knowledge_sources ADD CONSTRAINT ai_knowledge_sources_byte_size_check CHECK (byte_size >= 0) NOT VALID;
ALTER TABLE ai_knowledge_sources VALIDATE CONSTRAINT ai_knowledge_sources_byte_size_check;
UPDATE ai_knowledge_sources s SET byte_size = d.bytes
  FROM (SELECT account_id, source_id, sum(octet_length(content))::bigint AS bytes FROM ai_knowledge_documents
        WHERE source_id IS NOT NULL GROUP BY account_id, source_id) d
  WHERE d.account_id = s.account_id AND d.source_id = s.id AND d.bytes > 0;

-- Keys. Must equal LIMITS in src/lib/billing/entitlements-catalogue.ts (a unit test compares them).
CREATE OR REPLACE FUNCTION crm_plan_limit_keys() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
  SELECT ARRAY['seats','segments','lists','campaign_recipients','active_flows','active_automations',
    'ai_messages','monthly_active_contacts','storage_bytes','whatsapp_numbers','appointment_staff',
    'instagram_accounts','ai_tokens_monthly','contacts','integrations','messages_monthly',
    'sequences','pipelines','appointment_locations','custom_fields','whatsapp_forms','products','ai_agents',
    'knowledge_base_bytes']::text[]
$$;

-- Current usage of one limit for one workspace, counted the way the gates count
-- (src/lib/billing/usage.ts currentUsage, limits.ts countItems and knowledgeBaseBytes,
-- integration-count.ts). ai_messages: whole AI credits used this IST month.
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
    WHEN 'ai_messages' THEN SELECT COALESCE(max(u.value), 0) / 4 INTO result FROM usage_counters u
      WHERE u.account_id = p_account AND u.metric = 'ai_credit_quarters' AND u.period = v_period;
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
    WHEN 'knowledge_base_bytes' THEN SELECT
        (SELECT COALESCE(sum(ks.byte_size), 0) FROM ai_knowledge_sources ks WHERE ks.account_id = p_account)
      + (SELECT COALESCE(sum(octet_length(kd.content)), 0) FROM ai_knowledge_documents kd WHERE kd.account_id = p_account AND kd.source_id IS NULL)
      INTO result;
    ELSE result := NULL; -- campaign_recipients (per campaign), monthly_active_contacts and messages_monthly (monthly, not counted here)
  END CASE;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION crm_platform_usage_value(uuid, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 4. Plan versions. Granting basic/pro/scale subscriptions not pinned yet keep the terms they resolve to now.
UPDATE account_subscriptions s SET plan_version_id = v.id
  FROM plans p JOIN plan_versions v ON v.plan_id = p.id AND v.version = p.current_version
  WHERE p.id = s.plan_id AND s.plan_id IN ('basic','pro','scale') AND s.plan_version_id IS NULL
    AND s.status NOT IN ('suspended','cancelled','incomplete');

-- Publish current+1 of basic, pro and scale: the live terms plus the knowledge base size.
DO $$
DECLARE item record; cur plans%ROWTYPE; v_limits jsonb;
BEGIN
  FOR item IN SELECT * FROM (VALUES ('basic', 26214400), ('pro', 262144000), ('scale', 1073741824)) AS v(id, bytes) LOOP
    SELECT * INTO cur FROM plans WHERE id = item.id FOR UPDATE;
    IF NOT FOUND THEN CONTINUE; END IF;
    v_limits := cur.limits || jsonb_build_object('knowledge_base_bytes', item.bytes);
    PERFORM crm_platform_publish_plan_version(item.id, cur.features, v_limits,
      'Knowledge base size (migration 20261221000000_ai_credits_knowledge_size)', 'migration@bodhinox.invalid',
      crm_platform_plan_hash(item.id, cur.current_version, cur.features, v_limits));
  END LOOP;
END $$;
