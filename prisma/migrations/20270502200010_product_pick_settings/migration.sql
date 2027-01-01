-- Backlog 357: the automatic message with a recommended product (behind PRODUCT_PICKS_ENABLED): the store's own switch, its
-- marketing template and the days between two messages to one person.
--
-- Written by admins only (the tenant_write policy); the server checks the template.
-- crm_product_pick_accounts(): the workspaces that turned it on and their raw timezone setting (validated in code), for the
--   worker's scheduler only. It reads through the owner policies of the win-back scheduler (20270222400000).
-- Additive: columns with constant defaults (no rewrite); the check is validated in 20270502200100.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270502200010_product_pick_settings.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shop_marketing_settings
  ADD COLUMN product_pick_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN product_pick_gap_days integer NOT NULL DEFAULT 30,
  ADD COLUMN product_pick_template_name text,
  ADD COLUMN product_pick_language text;
ALTER TABLE shop_marketing_settings ADD CONSTRAINT shop_marketing_settings_product_pick_check CHECK (
  product_pick_gap_days BETWEEN 7 AND 180
  AND (product_pick_template_name IS NULL) = (product_pick_language IS NULL)
  AND char_length(coalesce(product_pick_template_name, '')) <= 512
  AND char_length(coalesce(product_pick_language, '')) <= 15
  AND (NOT product_pick_enabled OR product_pick_template_name IS NOT NULL)) NOT VALID;
GRANT UPDATE (product_pick_enabled, product_pick_gap_days, product_pick_template_name, product_pick_language)
  ON shop_marketing_settings TO bodhinox_app;

CREATE FUNCTION crm_product_pick_accounts() RETURNS TABLE(account_id uuid, timezone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT m.account_id, s.timezone
  FROM shop_marketing_settings m
  LEFT JOIN workspace_inbox_settings s ON s.account_id = m.account_id
  WHERE m.product_pick_enabled
$$;
REVOKE ALL ON FUNCTION crm_product_pick_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_product_pick_accounts() TO bodhinox_worker;

COMMIT;
