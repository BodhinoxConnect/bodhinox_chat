-- fix-h (wave 30): the link page without a shop, behind the existing LINK_PAGE_V2_ENABLED. Additive.
-- shop_link_page.published: "this page is public by itself, without a published shop" (enabled keeps its meaning: the page is
-- on). Existing rows stay false, so a page turned on next to an unpublished shop goes public only once an admin saves it again.
-- resolve_public_link_page(handle): the worker-only lookup of such a page's workspace.
-- crm_plan_feature_keys gains link_page (20270309300100 turns it on for every plan).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270309300000_link_page_standalone.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shop_link_page ADD COLUMN published boolean NOT NULL DEFAULT false;
GRANT UPDATE (published) ON shop_link_page TO bodhinox_app;

-- FORCE RLS applies to the definer's owner too (pattern 20261126100000_public_shop).
DO $$ BEGIN
  EXECUTE format('CREATE POLICY shop_link_page_migration_owner ON shop_link_page FOR SELECT TO %I USING (true)', current_user); -- additive-exception: owner read policy for the lookup below; a brief lock under the 5s lock_timeout
END $$;

CREATE FUNCTION resolve_public_link_page(p_handle text)
RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT s.account_id FROM shop_storefronts s JOIN shop_link_page l ON l.account_id = s.account_id
  WHERE s.handle = p_handle AND l.enabled AND l.published
$$;
REVOKE ALL ON FUNCTION resolve_public_link_page(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_public_link_page(text) TO bodhinox_worker;

-- Superset of 20270303100000_link_page_v2 with the new key last (must equal FEATURES in
-- src/lib/billing/entitlements-catalogue.ts; a unit test compares them). Grants are kept by CREATE OR REPLACE.
CREATE OR REPLACE FUNCTION crm_plan_feature_keys() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
  SELECT ARRAY['campaign_scheduling','contact_export','api_campaigns','click_tracking','retargeting',
    'workspace_attributes','appointments','storefront','online_meetings','courier_shipping','instagram',
    'broadcasts','ai_assistant','meta_ads','api_access','advanced_reports','member_channel_access','audit_log',
    'web_chat','web_chat_unbranded','shop_unbranded','link_page_plus','link_page']::text[]
$$;

COMMIT;
