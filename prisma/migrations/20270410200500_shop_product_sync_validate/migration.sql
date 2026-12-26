-- Backlog 333: validates the keys and checks that 20270410200100 to 20270410200400 added NOT VALID (a lighter lock, so reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_product_sync VALIDATE CONSTRAINT shop_product_sync_shopify_fkey;
ALTER TABLE shop_product_sync VALIDATE CONSTRAINT shop_product_sync_woo_fkey;
ALTER TABLE shop_variant_sources VALIDATE CONSTRAINT shop_variant_sources_variant_fkey;
ALTER TABLE shop_platform_imports VALIDATE CONSTRAINT shop_platform_imports_trigger_check;
ALTER TABLE shop_platform_imports VALIDATE CONSTRAINT shop_platform_imports_key_check;
ALTER TABLE shop_platform_imports VALIDATE CONSTRAINT shop_platform_imports_sync_fkey;
COMMIT;
