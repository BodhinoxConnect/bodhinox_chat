-- Backlog 299: a tracked link can open a web address instead of a WhatsApp number, and the address can change later.
--
-- web_url: the https address. NULL, as on every row until now, is a WhatsApp link, also one whose number is gone. A link opens a
--   number or an address, never both, and a web link has no message, tag or assignment. The full check of the address is in the
--   code (src/lib/chat-links/web-url.ts), at save and again before each redirect. Admins only, through the table's own policy.
--
-- Additive, no default and no rewrite; inert while QR_WEB_LINKS_ENABLED is off. If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270425180000_chat_links_web_url.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat_links ADD COLUMN web_url text;
ALTER TABLE chat_links ADD CONSTRAINT chat_links_web_url_check CHECK (web_url IS NULL OR (
  web_url LIKE 'https://%' AND char_length(web_url) <= 2048
  AND whatsapp_config_id IS NULL AND prefill = '' AND tag_id IS NULL AND assign_to IS NULL)) NOT VALID; -- validated in 20270425180100

GRANT UPDATE (web_url) ON chat_links TO bodhinox_app;

COMMIT;
