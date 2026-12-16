-- V1.2 website chat, wave 5 (v1.2-w6): the plan key web_chat_unbranded (hides the widget's
-- "Powered by Bodhinox Connect" line). Additive: no table, plan row or plan version changes, so the
-- key reads as off on every plan until the owner sets it, and nothing reads it while WEBCHAT_ENABLED is off.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Superset of 20270204200000_web_chat_tables with the new key last (must equal FEATURES in
-- src/lib/billing/entitlements-catalogue.ts; a unit test compares them). Grants are kept by CREATE OR REPLACE.
CREATE OR REPLACE FUNCTION crm_plan_feature_keys() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
  SELECT ARRAY['campaign_scheduling','contact_export','api_campaigns','click_tracking','retargeting',
    'workspace_attributes','appointments','storefront','online_meetings','courier_shipping','instagram',
    'broadcasts','ai_assistant','meta_ads','api_access','advanced_reports','member_channel_access','audit_log',
    'web_chat','web_chat_unbranded']::text[]
$$;

COMMIT;
