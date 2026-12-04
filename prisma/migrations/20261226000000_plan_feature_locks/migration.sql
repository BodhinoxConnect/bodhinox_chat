-- Plan feature locks (docs/billing-limits.md, "Features").
--
-- 1. Seven new feature keys a plan can lock: broadcasts, ai_assistant, meta_ads,
--    api_access, advanced_reports, member_channel_access, audit_log.
--    crm_plan_feature_keys is replaced with a superset in FEATURES order
--    (src/lib/billing/entitlements-catalogue.ts; a unit test compares them). Its
--    grants are kept by CREATE OR REPLACE.
-- 2. A missing key reads as off, so every plan, enterprise included, gets a new
--    version through crm_platform_publish_plan_version (never a raw UPDATE of
--    terms): every feature key set explicitly to the table below, the live limits
--    kept. Enterprise (the fallback of every workspace without a subscription)
--    has every key on, so unrestricted workspaces keep every feature.
--      free:       instagram
--      basic:      + broadcasts, campaign_scheduling, click_tracking, contact_export,
--                    ai_assistant, meta_ads, appointments, storefront
--      pro:        + online_meetings, courier_shipping, retargeting, api_campaigns,
--                    workspace_attributes, api_access, advanced_reports, member_channel_access
--      scale, enterprise: every feature (audit_log included)
-- 3. Existing workspaces follow the plans (owner's decision, 2026-12-04): every
--    subscription of each plan is re-pinned to that plan's new version through
--    crm_platform_move_plan_subscribers, which writes a platform audit row and a
--    tenant audit row per moved workspace ('plan.subscriber_moved').
-- 4. Re-pinning can tighten limits for a workspace pinned to an older version. One
--    'billing.enforce_plan_limits' job per moved workspace is queued here, in the
--    same transaction as the re-pin; the worker runs the existing downgrade
--    archive (enforcePlanLimits: archives what does not fit, never deletes, and is
--    idempotent, so a retried or repeated job is safe). The dedupe key makes a
--    replay of this step queue nothing new.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- Keys. Must equal FEATURES in src/lib/billing/entitlements-catalogue.ts (a unit test compares them).
CREATE OR REPLACE FUNCTION crm_plan_feature_keys() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
  SELECT ARRAY['campaign_scheduling','contact_export','api_campaigns','click_tracking','retargeting',
    'workspace_attributes','appointments','storefront','online_meetings','courier_shipping','instagram',
    'broadcasts','ai_assistant','meta_ads','api_access','advanced_reports','member_channel_access','audit_log']::text[]
$$;

-- ---------------------------------------------------------------------------
-- New versions: every key explicit (missing = off), live limits kept.
DO $$
DECLARE
  item record; cur plans%ROWTYPE; v_features jsonb;
  all_off jsonb := (SELECT jsonb_object_agg(k, false) FROM unnest(crm_plan_feature_keys()) k);
  all_on jsonb := (SELECT jsonb_object_agg(k, true) FROM unnest(crm_plan_feature_keys()) k);
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('free', '["instagram"]'::jsonb),
    ('basic', '["instagram","broadcasts","campaign_scheduling","click_tracking","contact_export","ai_assistant","meta_ads",
      "appointments","storefront"]'::jsonb),
    ('pro', '["instagram","broadcasts","campaign_scheduling","click_tracking","contact_export","ai_assistant","meta_ads",
      "appointments","storefront","online_meetings","courier_shipping","retargeting","api_campaigns","workspace_attributes",
      "api_access","advanced_reports","member_channel_access"]'::jsonb),
    ('scale', NULL),
    ('enterprise', NULL)
  ) AS v(id, features_on) LOOP
    SELECT * INTO cur FROM plans WHERE id = item.id FOR UPDATE;
    IF NOT FOUND THEN CONTINUE; END IF;
    v_features := CASE WHEN item.features_on IS NULL THEN all_on
      ELSE all_off || (SELECT jsonb_object_agg(f, true) FROM jsonb_array_elements_text(item.features_on) f) END;
    PERFORM crm_platform_publish_plan_version(item.id, v_features, cur.limits,
      'Feature locks (migration 20261226000000_plan_feature_locks)', 'migration@bodhinox.invalid',
      crm_platform_plan_hash(item.id, cur.current_version, v_features, cur.limits));
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Every subscription follows its plan's new version; moved workspaces are brought
-- within the limits by the worker's downgrade archive.
DO $$
DECLARE p record; moved record;
BEGIN
  FOR p IN SELECT id, current_version FROM plans ORDER BY sort, id LOOP
    FOR moved IN SELECT * FROM crm_platform_move_plan_subscribers(p.id, p.current_version, 'migration@bodhinox.invalid',
        'Feature locks: existing workspaces follow the plans (migration 20261226000000_plan_feature_locks)') LOOP
      CONTINUE WHEN NOT moved.changed;
      INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
        VALUES ('billing.enforce_plan_limits', moved.account_id, '{}'::jsonb,
          'plan-feature-locks:enforce:' || moved.account_id::text, 5)
        ON CONFLICT (dedupe_key) DO NOTHING;
    END LOOP;
  END LOOP;
END $$;
