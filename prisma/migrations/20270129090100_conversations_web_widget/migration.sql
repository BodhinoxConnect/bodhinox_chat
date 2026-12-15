SET LOCAL lock_timeout = '5s';
-- V1.2 website chat, wave 1: a conversation can be on a third channel, 'webchat', and then names its
-- website chat widget and never a WhatsApp number or an Instagram account. Nothing creates a webchat
-- conversation yet (v1.2-w2 does). Additive: the new column is nullable with no default (no table
-- rewrite); the foreign key and the wider check are added NOT VALID and validated by
-- 20270129090300_conversations_web_widget_validate under SHARE UPDATE EXCLUSIVE.
-- conversations_default_number() fills a number only for channel = 'whatsapp', so a webchat insert
-- passes the check.
ALTER TABLE conversations ADD COLUMN web_widget_id uuid;
ALTER TABLE conversations ADD CONSTRAINT conversations_web_widget_id_fkey
  FOREIGN KEY (account_id, web_widget_id) REFERENCES web_widgets(account_id, id) NOT VALID;
-- Superset of 20261109101000_conversation_channel (the only definition on main): every row it accepts
-- has web_widget_id NULL today, so every existing row still passes.
ALTER TABLE conversations DROP CONSTRAINT conversations_channel_sender_check; -- additive-exception: re-added below in the same transaction as a superset (adds 'webchat')
ALTER TABLE conversations ADD CONSTRAINT conversations_channel_sender_check CHECK (
  (channel = 'whatsapp' AND instagram_account_id IS NULL AND web_widget_id IS NULL)
  OR (channel = 'instagram' AND instagram_account_id IS NOT NULL AND whatsapp_config_id IS NULL AND web_widget_id IS NULL)
  OR (channel = 'webchat' AND web_widget_id IS NOT NULL AND instagram_account_id IS NULL AND whatsapp_config_id IS NULL)) NOT VALID;
