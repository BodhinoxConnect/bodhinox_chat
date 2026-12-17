-- v1.4-j: validates the two checks added NOT VALID in 20270222400000 and 20270222400010 (reads without blocking writes; the new
-- columns hold their defaults everywhere).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270222400100_winback_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shop_marketing_settings VALIDATE CONSTRAINT shop_marketing_settings_winback_check;
ALTER TABLE contact_nudges VALIDATE CONSTRAINT contact_nudges_coupon_code_check;

COMMIT;
