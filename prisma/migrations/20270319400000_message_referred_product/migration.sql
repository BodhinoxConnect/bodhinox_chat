-- v3.0-h ("Asked about this product", switch PRODUCT_INQUIRY_ENABLED, off by default). The column is written only by
-- src/lib/whatsapp/ingest.ts, with the message, and never by a browser.
--
-- referred_product_retailer_id: Meta's product_retailer_id when the customer used "Message business" on a catalogue
-- product (trimmed, 1 to 200 characters, checked by src/lib/commerce/product-inquiry.ts). The product is looked up in
-- the workspace's own catalogue when the chat is read, so there is no foreign key.
--
-- Additive: one nullable column without a default (no table rewrite, no scan, so no check either). The table's forced
-- RLS policies and table-level grants already cover it.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE messages ADD COLUMN referred_product_retailer_id TEXT;
COMMIT;
