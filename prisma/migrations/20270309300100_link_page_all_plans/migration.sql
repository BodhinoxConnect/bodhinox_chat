-- fix-h, owner decision of 18 December 2026: the link page is free on every plan, with no store plan needed. The key
-- link_page (the link page without a shop) is turned on for every plan through the plan versions, so the owner can change it
-- later in the platform console without code.
-- 1. Every plan publishes version current+1: its live terms plus link_page = true (crm_platform_publish_plan_version, as
--    20270303100020_link_page_plus_all_plans did). Nothing else changes.
-- 2. Every earlier version of every plan gains link_page = true, so a workspace pinned to an earlier version gets it too
--    (jsonb || keeps the right side, so a version that already sets the key keeps its value). No other key changes.
-- Nothing reads the key while LINK_PAGE_V2_ENABLED is off, and the customer plan payloads leave it out
-- (src/lib/webchat/plan-keys.ts). No table or tenant data changes.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270309300100_link_page_all_plans.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE item record; v_features jsonb;
BEGIN
  FOR item IN SELECT * FROM plans ORDER BY id FOR UPDATE LOOP
    v_features := item.features || '{"link_page": true}'::jsonb;
    PERFORM crm_platform_publish_plan_version(item.id, v_features, item.limits,
      'Link page without a shop on every plan (migration 20270309300100_link_page_all_plans)', 'migration@bodhinox.invalid',
      crm_platform_plan_hash(item.id, item.current_version, v_features, item.limits));
  END LOOP;
  UPDATE plan_versions v SET features = '{"link_page": true}'::jsonb || v.features -- additive-exception: adds one new key to earlier plan versions by owner decision; no existing key changes
    WHERE NOT (v.features ? 'link_page');
END $$;

COMMIT;
