-- v1.4-j: win-back messages and the reorder reminder for store orders (behind WINBACK_REMINDERS_ENABLED; nothing reads these
-- columns while it is off).
--
-- winback_*: the store's own switch, the days after the last order, its marketing template and an optional single-use code.
-- external_reorder_after_days: days after a Shopify or WooCommerce order ships until its reorder reminder; NULL = off.
-- Written by admins only (the tenant_write policy); the server checks the template.
-- crm_winback_accounts(): the workspaces that turned win-back on and their raw timezone setting (validated in code), for the
--   worker's scheduler only. The table forces RLS on its owner too, hence the owner read policy.
-- Additive: columns with constant defaults (no rewrite); the check is validated in 20270222400100.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270222400000_winback_settings.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shop_marketing_settings
  ADD COLUMN winback_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN winback_after_days integer NOT NULL DEFAULT 60,
  ADD COLUMN winback_template_name text,
  ADD COLUMN winback_language text,
  ADD COLUMN winback_coupon_bps integer,
  ADD COLUMN winback_coupon_hours integer,
  ADD COLUMN external_reorder_after_days integer;
ALTER TABLE shop_marketing_settings ADD CONSTRAINT shop_marketing_settings_winback_check CHECK (
  winback_after_days BETWEEN 14 AND 365
  AND (winback_template_name IS NULL) = (winback_language IS NULL)
  AND char_length(coalesce(winback_template_name, '')) <= 512
  AND char_length(coalesce(winback_language, '')) <= 15
  AND (NOT winback_enabled OR winback_template_name IS NOT NULL)
  AND (winback_coupon_bps IS NULL) = (winback_coupon_hours IS NULL)
  AND (winback_coupon_bps IS NULL OR winback_coupon_bps BETWEEN 100 AND 10000)
  AND (winback_coupon_hours IS NULL OR winback_coupon_hours BETWEEN 24 AND 720)
  AND (external_reorder_after_days IS NULL OR external_reorder_after_days BETWEEN 1 AND 365)) NOT VALID;
GRANT UPDATE (winback_enabled, winback_after_days, winback_template_name, winback_language, winback_coupon_bps,
  winback_coupon_hours, external_reorder_after_days) ON shop_marketing_settings TO bodhinox_app;

DO $$ BEGIN -- additive-exception: owner-only read policy on a small settings table, brief lock under the 5s lock_timeout
  EXECUTE format('CREATE POLICY winback_scheduler_owner ON shop_marketing_settings FOR SELECT TO %I USING (true)', current_user);
END $$;

CREATE FUNCTION crm_winback_accounts() RETURNS TABLE(account_id uuid, timezone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT m.account_id, s.timezone
  FROM shop_marketing_settings m
  LEFT JOIN workspace_inbox_settings s ON s.account_id = m.account_id
  WHERE m.winback_enabled
$$;
REVOKE ALL ON FUNCTION crm_winback_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_winback_accounts() TO bodhinox_worker;

COMMIT;
