-- v1.4-a: validates the two checks and the key added NOT VALID in 20270220500000, 20270220500010 and 20270220500030 (reads
-- without blocking writes; the new columns are NULL everywhere and the new table is empty).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270220500100_cart_reminder_series_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shop_marketing_settings VALIDATE CONSTRAINT shop_marketing_settings_cart_steps_check;
ALTER TABLE coupons VALIDATE CONSTRAINT coupons_auto_source_check;
ALTER TABLE storefront_session_reminders VALIDATE CONSTRAINT storefront_session_reminders_session_fkey;

COMMIT;
