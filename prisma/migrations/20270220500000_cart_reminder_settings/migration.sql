-- v1.4-a: the abandoned cart series (behind CART_REMINDER_SERIES_ENABLED).
--
-- shop_marketing_settings.abandoned_cart_steps: NULL = the one reminder as before, else 1 to 3 steps
--   [{ delay_minutes, template_name, language, coupon: { percent_bps, hours } | null }]. Written by admins only (the
--   tenant_write policy); the server checks each step. The delay of step 1 stays commerce_settings.abandoned_cart_delay_minutes.
-- Additive: a nullable column (no rewrite); the check is validated in 20270220500100.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270220500000_cart_reminder_settings.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shop_marketing_settings ADD COLUMN abandoned_cart_steps jsonb;
ALTER TABLE shop_marketing_settings ADD CONSTRAINT shop_marketing_settings_cart_steps_check CHECK (
  CASE WHEN abandoned_cart_steps IS NULL THEN true
    WHEN jsonb_typeof(abandoned_cart_steps) <> 'array' THEN false
    ELSE jsonb_array_length(abandoned_cart_steps) BETWEEN 1 AND 3 AND pg_column_size(abandoned_cart_steps) <= 4096 END) NOT VALID;
GRANT UPDATE (abandoned_cart_steps) ON shop_marketing_settings TO bodhinox_app;

COMMIT;
