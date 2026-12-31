-- v2.3-f: a conversation can be on a fourth channel, 'messenger', and then names its Facebook Page and never a WhatsApp number,
-- an Instagram account or a widget. The check is a superset of 20270204200100 (every existing row has messenger_page_id NULL).
-- conversations_default_number() fills a number only for 'whatsapp'. Validated in 20270415100900.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270415100300_conversations_messenger.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE conversations ADD COLUMN messenger_page_id uuid;
ALTER TABLE conversations ADD CONSTRAINT conversations_messenger_page_id_fkey
  FOREIGN KEY (account_id, messenger_page_id) REFERENCES messenger_pages(account_id, id) NOT VALID;
ALTER TABLE conversations DROP CONSTRAINT conversations_channel_sender_check; -- additive-exception: re-added below in the same transaction as a superset (adds 'messenger')
ALTER TABLE conversations ADD CONSTRAINT conversations_channel_sender_check CHECK (
  (channel = 'whatsapp' AND instagram_account_id IS NULL AND web_widget_id IS NULL AND messenger_page_id IS NULL)
  OR (channel = 'instagram' AND instagram_account_id IS NOT NULL AND whatsapp_config_id IS NULL AND web_widget_id IS NULL AND messenger_page_id IS NULL)
  OR (channel = 'webchat' AND web_widget_id IS NOT NULL AND instagram_account_id IS NULL AND whatsapp_config_id IS NULL AND messenger_page_id IS NULL)
  OR (channel = 'messenger' AND messenger_page_id IS NOT NULL AND instagram_account_id IS NULL AND whatsapp_config_id IS NULL AND web_widget_id IS NULL)) NOT VALID;

COMMIT;
