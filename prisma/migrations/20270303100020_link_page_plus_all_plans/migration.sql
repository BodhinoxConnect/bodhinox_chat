-- v2.4-e1, owner decision (master plan section 10.1, 18 December 2026): the link-in-bio page's extras (link_page_plus:
-- more than 12 links and the sign-up block) are free on every plan. The key is turned on for every plan through the plan
-- versions, so the owner can change it later in the platform console without code.
-- 1. Every plan publishes version current+1: its live terms plus link_page_plus = true (crm_platform_publish_plan_version,
--    as 20270110000000_ai_knowledge_limits did). Nothing else changes, so a workspace on the live terms keeps every other
--    term.
-- 2. Every earlier version of every plan gains link_page_plus = true, so a workspace pinned to an earlier version gets it
--    too (jsonb || keeps the right side, so a version that already sets the key keeps its value). No other key changes.
-- Nothing reads the key while LINK_PAGE_V2_ENABLED is off, and the customer plan payloads leave it out
-- (src/lib/webchat/plan-keys.ts). The page itself still needs a published shop, which needs the 'storefront' feature.
-- No table or tenant data changes.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE item record; v_features jsonb;
BEGIN
  FOR item IN SELECT * FROM plans ORDER BY id FOR UPDATE LOOP
    v_features := item.features || '{"link_page_plus": true}'::jsonb;
    PERFORM crm_platform_publish_plan_version(item.id, v_features, item.limits,
      'Link page extras on every plan (migration 20270303100020_link_page_plus_all_plans)', 'migration@bodhinox.invalid',
      crm_platform_plan_hash(item.id, item.current_version, v_features, item.limits));
  END LOOP;
  UPDATE plan_versions v SET features = '{"link_page_plus": true}'::jsonb || v.features -- additive-exception: adds one new key to earlier plan versions by owner decision; no existing key changes
    WHERE NOT (v.features ? 'link_page_plus');
END $$;

COMMIT;
