-- A04 (237, the holding reply), read only while INBOX_WAIT_REPLY_ENABLED is on. All off or empty:
--   wait_reply_whatsapp_enabled, wait_reply_instagram_enabled  the switch of each channel; needs a text and minutes.
--   wait_reply_text                 the workspace's own text, 1 to 300 characters.
--   wait_reply_minutes              5 to 720: how long a customer waits without an answer.
--   wait_reply_sooner_when_offline  after 2 minutes when nobody is online.
--   wait_reply_later_in_chat        also after a person answered in the chat.
-- What was sent is in away_message_sends (window_key 'wait:<message id>'). Additive: constant defaults, no table rewrite.
-- Covered by the table's grants and policies (admins write). The checks are validated in 20270413223100.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413223000_inbox_wait_reply, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE workspace_inbox_settings ADD COLUMN wait_reply_whatsapp_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE workspace_inbox_settings ADD COLUMN wait_reply_instagram_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE workspace_inbox_settings ADD COLUMN wait_reply_text text;
ALTER TABLE workspace_inbox_settings ADD COLUMN wait_reply_minutes integer;
ALTER TABLE workspace_inbox_settings ADD COLUMN wait_reply_sooner_when_offline boolean NOT NULL DEFAULT false;
ALTER TABLE workspace_inbox_settings ADD COLUMN wait_reply_later_in_chat boolean NOT NULL DEFAULT false;
ALTER TABLE workspace_inbox_settings ADD CONSTRAINT workspace_inbox_settings_wait_reply_text_check
  CHECK (char_length(btrim(wait_reply_text)) >= 1 AND char_length(wait_reply_text) <= 300) NOT VALID;
ALTER TABLE workspace_inbox_settings ADD CONSTRAINT workspace_inbox_settings_wait_reply_minutes_check
  CHECK (wait_reply_minutes BETWEEN 5 AND 720) NOT VALID;
ALTER TABLE workspace_inbox_settings ADD CONSTRAINT workspace_inbox_settings_wait_reply_complete_check
  CHECK (NOT (wait_reply_whatsapp_enabled OR wait_reply_instagram_enabled) OR (wait_reply_text IS NOT NULL AND wait_reply_minutes IS NOT NULL)) NOT VALID;
COMMIT;
