-- v2.1-d: a connected CRM counts toward the plan's integrations. crm_platform_usage_value is the definition of
-- 20270204200000_web_chat_tables with that one term added (src/lib/billing/integration-count.ts counts the same). CREATE OR REPLACE
-- keeps the owner and the grants.
BEGIN;
SET LOCAL lock_timeout = '5s';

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
      + (SELECT count(*) FROM crm_connections x WHERE x.account_id = p_account)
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
    WHEN 'web_widgets' THEN SELECT count(*) INTO result FROM web_widgets ww
      WHERE ww.account_id = p_account AND ww.deleted_at IS NULL;
    ELSE result := NULL; -- campaign_recipients (per campaign), knowledge_file_bytes (per file), ai_context_tokens (per reply),
      -- monthly_active_contacts and messages_monthly (monthly, not counted here)
  END CASE;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION crm_platform_usage_value(uuid, text) FROM PUBLIC;

COMMIT;
