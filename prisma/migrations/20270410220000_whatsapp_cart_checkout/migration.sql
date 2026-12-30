-- Backlog 340: where a WhatsApp catalogue cart is finished. 'bodhinox' (as before), 'shopify' (a Shopify cart link) or 'none' (no link).
-- Read only while SHOPIFY_CART_LINK_ENABLED is on. Admins write it (column grant, existing policy). Additive.
-- 20270410220300 validates the check.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270410220000_whatsapp_cart_checkout.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE commerce_settings ADD COLUMN whatsapp_cart_checkout text NOT NULL DEFAULT 'bodhinox';
ALTER TABLE commerce_settings ADD CONSTRAINT commerce_settings_whatsapp_cart_checkout_check
  CHECK (whatsapp_cart_checkout IN ('bodhinox','shopify','none')) NOT VALID;
GRANT UPDATE (whatsapp_cart_checkout) ON commerce_settings TO bodhinox_app;
COMMIT;
