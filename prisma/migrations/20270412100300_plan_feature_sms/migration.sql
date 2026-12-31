-- v2.3-a: the plan key sms, on for every plan that has campaigns ('broadcasts'), off for the others. The owner can change it later in the
-- platform console without code.
-- 1. crm_plan_feature_keys gains sms, last (must equal FEATURES in src/lib/billing/entitlements-catalogue.ts; a unit test compares them).
-- 2. Every plan publishes version current+1: its live terms plus sms (as 20270309300100_link_page_all_plans did). Nothing else changes.
-- 3. Every earlier version that has campaigns gains sms = true, so a workspace pinned to it gets SMS too; a missing key reads as off.
-- Nothing reads the key while SMS_ENABLED is off, and the customer plan payloads leave it out (src/lib/webchat/plan-keys.ts).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270412100300_plan_feature_sms.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION crm_plan_feature_keys() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
  SELECT ARRAY['campaign_scheduling','contact_export','api_campaigns','click_tracking','retargeting',
    'workspace_attributes','appointments','storefront','online_meetings','courier_shipping','instagram',
    'broadcasts','ai_assistant','meta_ads','api_access','advanced_reports','member_channel_access','audit_log',
    'web_chat','web_chat_unbranded','shop_unbranded','link_page_plus','link_page','sms']::text[]
$$;

DO $$
DECLARE item record; v_features jsonb;
BEGIN
  FOR item IN SELECT * FROM plans ORDER BY id FOR UPDATE LOOP
    v_features := item.features || jsonb_build_object('sms', COALESCE(item.features->'broadcasts', 'false'::jsonb) = 'true'::jsonb);
    PERFORM crm_platform_publish_plan_version(item.id, v_features, item.limits,
      'SMS on every plan with campaigns (migration 20270412100300_plan_feature_sms)', 'migration@bodhinox.invalid',
      crm_platform_plan_hash(item.id, item.current_version, v_features, item.limits));
  END LOOP;
  UPDATE plan_versions v SET features = '{"sms": true}'::jsonb || v.features -- additive-exception: adds one new key to earlier plan versions; no existing key changes
    WHERE v.features->'broadcasts' = 'true'::jsonb AND NOT (v.features ? 'sms');
END $$;

COMMIT;
