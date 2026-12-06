-- AI knowledge limits per plan (docs/billing-limits.md, design 2026-12-05 managed AI, section B "Limits per plan").
--
-- 1. Three new limit keys, added to crm_plan_limit_keys (a superset; must equal LIMITS in
--    src/lib/billing/entitlements-catalogue.ts, a unit test compares them):
--      knowledge_sources     knowledge sources a workspace adds (its one learned-answers source never counts)
--      knowledge_file_bytes  the largest single uploaded knowledge file, in bytes
--      ai_context_tokens     tokens of knowledge plus conversation one AI reply may read
--    A missing key or JSON null is unlimited; the app still holds every plan to fixed ceilings
--    (LIMIT_CEILINGS: 1,000 sources, 50 MB per file, 32,000 tokens per reply).
-- 2. crm_platform_usage_value counts knowledge_sources (the body is 20270103000000's with that one
--    WHEN added; SECURITY DEFINER, search_path and the PUBLIC revoke are kept as they were). The two
--    per-use keys have no running total (NULL, like campaign_recipients).
-- 3. Plan versions current+1 of free (0 / 0 / 0), basic (20 sources, 5 MB, 4,000 tokens), pro (100, 20 MB,
--    8,000) and scale (500, 50 MB, 16,000) are published through crm_platform_publish_plan_version, after
--    pinning every granting free/basic/pro/scale subscription not pinned yet to the version it resolves to
--    now (as 20261221000000_ai_credits_knowledge_size did), so their other terms do not change.
--    enterprise is untouched (its limits stay unlimited).
-- 4. Owner decision: existing subscribers get the new values for these three keys only. Every earlier
--    version of free/basic/pro/scale gains the same three values (a key a version already has is kept),
--    so a workspace pinned to an earlier Starter version now has 20 sources, 5 MB files and 4,000
--    context tokens, and every other pinned term stays as it was. The keys did not exist before, so no
--    earlier value is overwritten. Existing knowledge is never removed: a workspace over a new limit
--    keeps its sources; only new additions are refused.
-- No table or tenant data changes.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. Keys.
CREATE OR REPLACE FUNCTION crm_plan_limit_keys() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
  SELECT ARRAY['seats','segments','lists','campaign_recipients','active_flows','active_automations',
    'ai_messages','monthly_active_contacts','storage_bytes','whatsapp_numbers','appointment_staff',
    'instagram_accounts','ai_tokens_monthly','contacts','integrations','messages_monthly',
    'sequences','pipelines','appointment_locations','custom_fields','whatsapp_forms','products','ai_agents',
    'knowledge_base_bytes','knowledge_sources','knowledge_file_bytes','ai_context_tokens']::text[]
$$;

-- ---------------------------------------------------------------------------
-- 2. Console usage (src/lib/billing/usage.ts currentUsage, limits.ts countKnowledgeSources).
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
      AND (f.status = 'active' OR (f.status = 'draft' AND (cardinality(f.test_numbers) > 0 OR cardinality(f.test_usernames) > 0)));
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
    WHEN 'knowledge_sources' THEN SELECT count(*) INTO result FROM ai_knowledge_sources ks2
      WHERE ks2.account_id = p_account AND ks2.kind <> 'learning';
    ELSE result := NULL; -- campaign_recipients (per campaign), knowledge_file_bytes (per file), ai_context_tokens (per reply),
      -- monthly_active_contacts and messages_monthly (monthly, not counted here)
  END CASE;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION crm_platform_usage_value(uuid, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 3. Plan versions. Granting subscriptions not pinned yet keep the terms they resolve to now.
UPDATE account_subscriptions s SET plan_version_id = v.id
  FROM plans p JOIN plan_versions v ON v.plan_id = p.id AND v.version = p.current_version
  WHERE p.id = s.plan_id AND s.plan_id IN ('free','basic','pro','scale') AND s.plan_version_id IS NULL
    AND s.status NOT IN ('suspended','cancelled','incomplete');

-- Publish current+1: the live terms plus the three knowledge limits.
DO $$
DECLARE item record; cur plans%ROWTYPE; v_limits jsonb;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('free', 0, 0, 0),
    ('basic', 20, 5242880, 4000),
    ('pro', 100, 20971520, 8000),
    ('scale', 500, 52428800, 16000)
  ) AS v(id, sources, file_bytes, context_tokens) LOOP
    SELECT * INTO cur FROM plans WHERE id = item.id FOR UPDATE;
    IF NOT FOUND THEN CONTINUE; END IF;
    v_limits := cur.limits || jsonb_build_object('knowledge_sources', item.sources,
      'knowledge_file_bytes', item.file_bytes, 'ai_context_tokens', item.context_tokens);
    PERFORM crm_platform_publish_plan_version(item.id, cur.features, v_limits,
      'AI knowledge limits (migration 20270110000000_ai_knowledge_limits)', 'migration@bodhinox.invalid',
      crm_platform_plan_hash(item.id, cur.current_version, cur.features, v_limits));
    -- 4. Earlier versions gain the three keys (jsonb || keeps the right side, so a key already set wins).
    UPDATE plan_versions v SET limits = jsonb_build_object('knowledge_sources', item.sources, -- additive-exception: adds three new keys to earlier plan versions by owner decision; no existing key changes
        'knowledge_file_bytes', item.file_bytes, 'ai_context_tokens', item.context_tokens) || v.limits
      WHERE v.plan_id = item.id AND NOT (v.limits ? 'knowledge_sources' AND v.limits ? 'knowledge_file_bytes' AND v.limits ? 'ai_context_tokens');
  END LOOP;
END $$;
