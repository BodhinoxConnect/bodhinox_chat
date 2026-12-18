-- v2.4-e1: link-in-bio page with more links and a sign-up block, behind LINK_PAGE_V2_ENABLED. Additive.
-- shop_link_page gains the sign-up block's settings (row security as for the rest of the row: agents read, admins write).
-- shop_link_page_links_check is re-added as a superset of 20261201005000_shop_marketing (at most 100 links and 64 KiB
-- instead of 12 and 6 KiB), NOT VALID here and validated in 20270303100100_link_page_v2_validate. The app still caps a
-- save at 12 links unless the switch is on and the plan has link_page_plus.
-- crm_plan_feature_keys gains link_page_plus (the plan versions that turn it on follow in 20270303100020).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270303100000_link_page_v2.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shop_link_page ADD COLUMN signup_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN signup_title text CHECK (signup_title IS NULL OR char_length(signup_title) BETWEEN 1 AND 80),
  ADD COLUMN signup_ask_phone boolean NOT NULL DEFAULT false;
ALTER TABLE shop_link_page DROP CONSTRAINT shop_link_page_links_check; -- additive-exception: replaced below by a superset
ALTER TABLE shop_link_page ADD CONSTRAINT shop_link_page_links_check CHECK (jsonb_typeof(links) = 'array'
  AND jsonb_array_length(links) <= 100 AND pg_column_size(links) <= 65536) NOT VALID;
-- UPDATE on this table is granted per column (20261201005000_shop_marketing).
GRANT UPDATE (signup_enabled, signup_title, signup_ask_phone) ON shop_link_page TO bodhinox_app;

-- Superset of 20270224200000_shop_white_label with the new key last (must equal FEATURES in
-- src/lib/billing/entitlements-catalogue.ts; a unit test compares them). Grants are kept by CREATE OR REPLACE.
CREATE OR REPLACE FUNCTION crm_plan_feature_keys() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
  SELECT ARRAY['campaign_scheduling','contact_export','api_campaigns','click_tracking','retargeting',
    'workspace_attributes','appointments','storefront','online_meetings','courier_shipping','instagram',
    'broadcasts','ai_assistant','meta_ads','api_access','advanced_reports','member_channel_access','audit_log',
    'web_chat','web_chat_unbranded','shop_unbranded','link_page_plus']::text[]
$$;

COMMIT;
