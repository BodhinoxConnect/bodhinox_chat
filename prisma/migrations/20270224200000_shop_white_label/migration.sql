-- v1.4-g: no Bodhinox name on a shop's public pages and emails, behind SHOP_WHITE_LABEL_ENABLED. Additive.
-- shop_storefronts.hide_branding is the admin's choice (row security as for the rest of the row: agents read, admins write);
-- the plan key shop_unbranded says whether it counts. No plan row or plan version changes, so the key reads as off on
-- every plan until the owner sets it, and nothing reads either while the switch is off.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shop_storefronts ADD COLUMN hide_branding boolean NOT NULL DEFAULT false;
-- UPDATE on this table is granted per column.
GRANT UPDATE (hide_branding) ON shop_storefronts TO bodhinox_app;

-- Superset of 20270209300000_web_chat_unbranded_plan_key with the new key last (must equal FEATURES in
-- src/lib/billing/entitlements-catalogue.ts; a unit test compares them). Grants are kept by CREATE OR REPLACE.
CREATE OR REPLACE FUNCTION crm_plan_feature_keys() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
  SELECT ARRAY['campaign_scheduling','contact_export','api_campaigns','click_tracking','retargeting',
    'workspace_attributes','appointments','storefront','online_meetings','courier_shipping','instagram',
    'broadcasts','ai_assistant','meta_ads','api_access','advanced_reports','member_channel_access','audit_log',
    'web_chat','web_chat_unbranded','shop_unbranded']::text[]
$$;

COMMIT;
