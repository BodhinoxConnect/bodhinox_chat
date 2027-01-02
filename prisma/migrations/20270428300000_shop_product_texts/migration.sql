-- Backlog 304: optional short highlights and an optional text on the buy button of one product's page in the shop. Plain text, empty = as before.
-- Shown and written only with PRODUCT_CARDS_ENABLED. NOT VALID: no scan here, 20270428300100 validates it.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270428300000_shop_product_texts.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE shop_products
  ADD COLUMN highlights text,
  ADD COLUMN buy_button_text text;
ALTER TABLE shop_products ADD CONSTRAINT shop_products_page_texts_check
  CHECK ((highlights IS NULL OR char_length(highlights) BETWEEN 1 AND 300)
    AND (buy_button_text IS NULL OR char_length(buy_button_text) BETWEEN 1 AND 30)) NOT VALID;
GRANT UPDATE (highlights, buy_button_text) ON shop_products TO bodhinox_app;
COMMIT;
