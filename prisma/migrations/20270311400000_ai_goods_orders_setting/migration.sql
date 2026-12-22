-- left-d: the workspace switch "AI may take orders for goods that ship" (AI > Assistant features), off by default.
-- Used only while AI_ORDER_TAKING_ENABLED (with AI_SELLING_ENABLED and AI_RICH_REPLIES_ENABLED) is "true". A constant
-- default, so no table rewrite.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270311400000_ai_goods_orders_setting, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ai_workspace_settings ADD COLUMN goods_orders_enabled boolean NOT NULL DEFAULT false;
COMMIT;
