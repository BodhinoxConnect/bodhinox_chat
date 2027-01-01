-- Backlog 357: validates the check added NOT VALID in 20270502200010 (reads without blocking writes; the new columns hold their
-- defaults everywhere).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270502200100_product_pick_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shop_marketing_settings VALIDATE CONSTRAINT shop_marketing_settings_product_pick_check;

COMMIT;
