-- v1.1-c: AI and bots stand down when the owner replies from the WhatsApp Business phone app.
-- A fresh smb_message_echoes row (never history, never older than 24 h) stamps the conversation and
-- pauses automated replies in that chat for ai_configs.phone_app_pause_minutes (default 240, 15..1440),
-- in the same transaction as the echo (src/lib/whatsapp/coexistence-webhooks.ts).
--   conversations.phone_app_reply_at      newest phone-app echo that was at most 24 h old when it arrived
--   conversations.phone_app_paused_until  the end time the echo pause wrote; equals bot_paused_until only
--                                         while the running pause is the phone-app one
--   whatsapp_config.phone_app_last_seen_at newest echo time on this number
-- All columns are nullable or constant-default (metadata-only); ai_configs has one row per workspace.
-- Existing table grants and row-level policies already cover these columns.
SET LOCAL lock_timeout = '5s';

ALTER TABLE conversations ADD COLUMN phone_app_reply_at TIMESTAMPTZ;
ALTER TABLE conversations ADD COLUMN phone_app_paused_until TIMESTAMPTZ;
ALTER TABLE whatsapp_config ADD COLUMN phone_app_last_seen_at TIMESTAMPTZ;
ALTER TABLE ai_configs ADD COLUMN phone_app_pause_minutes INTEGER NOT NULL DEFAULT 240
  CONSTRAINT ai_configs_phone_app_pause_minutes_check CHECK (phone_app_pause_minutes BETWEEN 15 AND 1440);
