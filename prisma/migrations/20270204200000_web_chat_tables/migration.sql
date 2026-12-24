SET LOCAL lock_timeout = '5s';
-- V1.2 website chat, wave 1 (foundation): three tables, the plan keys web_chat and web_widgets.
-- Nothing creates a visitor, session or webchat conversation yet (v1.2-w2 does); the admin API and
-- the Settings tab stay off until WEBCHAT_ENABLED=true (src/lib/webchat/config.ts). Additive.
--
-- Rules later batches inherit:
-- - Empty allowed_domains = the widget may be embedded nowhere (fail closed).
-- - public_key is an identifier, not a secret. It is resolved to a workspace by a SECURITY DEFINER
--   function that w2 adds in its own migration; w1 adds none.
-- - Contact merge/erase must re-point web_visitors.contact_id and web_chat_sessions.contact_id
--   (w2/w5); the foreign keys only detach (SET NULL).
-- - Per-widget options with no column go into web_widgets.settings (e.g. w3 visitor uploads);
--   w5 pre-chat form -> prechat_form, w6 -> appearance, w7 -> display_rules. No migration needed.
-- - Visitor tokens are stored as SHA-256 only (token_hash); the app role can never read it.
-- - No IP address column, ever. page_url is stored without query string or fragment (utm_* go to
--   their own columns).
-- - Widgets are soft-deleted (deleted_at) so conversations keep their widget.
-- No plan row or plan version changes: web_chat stays off and web_widgets unlimited until the owner
-- publishes plan versions.

-- ================================================================ web_widgets
CREATE TABLE web_widgets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  -- An identifier, not a secret (the name avoids the secret-column patterns).
  public_key text NOT NULL UNIQUE CHECK (public_key ~ '^wk_[A-Za-z0-9_-]{24}$'),
  enabled boolean NOT NULL DEFAULT true,
  allowed_domains text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(allowed_domains) <= 20 AND array_to_string(allowed_domains, ' ') ~ '^[a-z0-9.* -]*$'),
  settings jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(settings) = 'object' AND octet_length(settings::text) <= 16384),
  appearance jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(appearance) = 'object' AND octet_length(appearance::text) <= 16384),
  display_rules jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(display_rules) = 'object' AND octet_length(display_rules::text) <= 16384),
  prechat_form jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(prechat_form) = 'object' AND octet_length(prechat_form::text) <= 16384),
  -- Historical audit identity of the admin who created it.
  created_by_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Soft delete: conversations keep their widget.
  deleted_at timestamptz,
  UNIQUE (account_id, id)
);
CREATE UNIQUE INDEX web_widgets_account_name ON web_widgets (account_id, lower(name)) WHERE deleted_at IS NULL;

ALTER TABLE web_widgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE web_widgets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON web_widgets FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY admin_write ON web_widgets FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT ON web_widgets TO bodhinox_app;
-- Never public_key or account_id; no DELETE (soft delete only).
GRANT UPDATE (name, enabled, allowed_domains, settings, appearance, display_rules, prechat_form, deleted_at)
  ON web_widgets TO bodhinox_app;
GRANT SELECT ON web_widgets TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON web_widgets FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ================================================================ web_visitors
-- One browser of one widget. Written only by the worker role (w2).
CREATE TABLE web_visitors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  web_widget_id uuid NOT NULL,
  -- SHA-256 of the visitor token, never the token.
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  contact_id uuid,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, web_widget_id) REFERENCES web_widgets(account_id, id),
  FOREIGN KEY (account_id, contact_id) REFERENCES contacts(account_id, id) ON DELETE SET NULL (contact_id)
);
CREATE INDEX web_visitors_widget_idx ON web_visitors (account_id, web_widget_id);
CREATE INDEX web_visitors_contact_idx ON web_visitors (account_id, contact_id) WHERE contact_id IS NOT NULL;

ALTER TABLE web_visitors ENABLE ROW LEVEL SECURITY;
ALTER TABLE web_visitors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON web_visitors FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON web_visitors FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- The app role never reads token_hash and never writes.
GRANT SELECT (id, account_id, web_widget_id, contact_id, first_seen_at, last_seen_at, created_at)
  ON web_visitors TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON web_visitors TO bodhinox_worker;

-- ================================================================ web_chat_sessions
-- One visit. No IP column, ever.
CREATE TABLE web_chat_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  web_widget_id uuid NOT NULL,
  web_visitor_id uuid NOT NULL,
  contact_id uuid,
  conversation_id uuid,
  page_url text CHECK (char_length(page_url) <= 2048 AND position('?' in page_url) = 0 AND position('#' in page_url) = 0),
  referrer_host text CHECK (char_length(referrer_host) <= 255 AND referrer_host ~ '^[a-z0-9.-]*$'),
  utm_source text CHECK (char_length(utm_source) <= 200),
  utm_medium text CHECK (char_length(utm_medium) <= 200),
  utm_campaign text CHECK (char_length(utm_campaign) <= 200),
  utm_term text CHECK (char_length(utm_term) <= 200),
  utm_content text CHECK (char_length(utm_content) <= 200),
  device text CHECK (device IN ('desktop','mobile','tablet')),
  browser text CHECK (char_length(browser) <= 40),
  country text CHECK (country ~ '^[A-Z]{2}$'),
  became_lead boolean NOT NULL DEFAULT false,
  lead_at timestamptz,
  consent_at timestamptz,
  consent_version text CHECK (char_length(consent_version) <= 64),
  whatsapp_opt_in_at timestamptz,
  started_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, web_widget_id) REFERENCES web_widgets(account_id, id),
  FOREIGN KEY (account_id, web_visitor_id) REFERENCES web_visitors(account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, contact_id) REFERENCES contacts(account_id, id) ON DELETE SET NULL (contact_id),
  FOREIGN KEY (account_id, conversation_id) REFERENCES conversations(account_id, id) ON DELETE SET NULL (conversation_id)
);
CREATE INDEX web_chat_sessions_started_idx ON web_chat_sessions (account_id, started_at);
CREATE INDEX web_chat_sessions_visitor_idx ON web_chat_sessions (account_id, web_visitor_id);
CREATE INDEX web_chat_sessions_conversation_idx ON web_chat_sessions (account_id, conversation_id) WHERE conversation_id IS NOT NULL;

ALTER TABLE web_chat_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE web_chat_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON web_chat_sessions FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON web_chat_sessions FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON web_chat_sessions TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON web_chat_sessions TO bodhinox_worker;

-- ================================================================ plan keys
-- Supersets with the new key last (must equal FEATURES / LIMITS in
-- src/lib/billing/entitlements-catalogue.ts; a unit test compares them). Grants are kept by
-- CREATE OR REPLACE.
CREATE OR REPLACE FUNCTION crm_plan_feature_keys() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
  SELECT ARRAY['campaign_scheduling','contact_export','api_campaigns','click_tracking','retargeting',
    'workspace_attributes','appointments','storefront','online_meetings','courier_shipping','instagram',
    'broadcasts','ai_assistant','meta_ads','api_access','advanced_reports','member_channel_access','audit_log',
    'web_chat']::text[]
$$;

CREATE OR REPLACE FUNCTION crm_plan_limit_keys() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
  SELECT ARRAY['seats','segments','lists','campaign_recipients','active_flows','active_automations',
    'ai_messages','monthly_active_contacts','storage_bytes','whatsapp_numbers','appointment_staff',
    'instagram_accounts','ai_tokens_monthly','contacts','integrations','messages_monthly',
    'sequences','pipelines','appointment_locations','custom_fields','whatsapp_forms','products','ai_agents',
    'knowledge_base_bytes','knowledge_sources','knowledge_file_bytes','ai_context_tokens',
    'web_widgets']::text[]
$$;

-- Console usage: 20270110000000_ai_knowledge_limits's body with web_widgets added
-- (src/lib/billing/usage.ts currentUsage, limits.ts ITEM_COUNTS). SECURITY DEFINER, search_path
-- and the PUBLIC revoke are kept as they were.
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
    WHEN 'web_widgets' THEN SELECT count(*) INTO result FROM web_widgets ww
      WHERE ww.account_id = p_account AND ww.deleted_at IS NULL;
    ELSE result := NULL; -- campaign_recipients (per campaign), knowledge_file_bytes (per file), ai_context_tokens (per reply),
      -- monthly_active_contacts and messages_monthly (monthly, not counted here)
  END CASE;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION crm_platform_usage_value(uuid, text) FROM PUBLIC;
