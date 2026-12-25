-- v1.4-b: validates the check and the three keys added NOT VALID in 20270221300000 and 20270221300030 to 20270221300050 (reads
-- without blocking writes; the new columns hold their defaults everywhere and the two new tables are empty).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270221300100_browse_reminder_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shop_marketing_settings VALIDATE CONSTRAINT shop_marketing_settings_browse_check;
ALTER TABLE contact_nudges VALIDATE CONSTRAINT contact_nudges_contact_fkey;
ALTER TABLE shop_product_views VALIDATE CONSTRAINT shop_product_views_contact_fkey;
ALTER TABLE shop_product_views VALIDATE CONSTRAINT shop_product_views_product_fkey;

COMMIT;
