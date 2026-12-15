SET LOCAL lock_timeout = '5s';
-- Validates what 20270129090100_conversations_web_widget added NOT VALID. VALIDATE takes SHARE UPDATE
-- EXCLUSIVE, so reads and writes continue during the scan.
ALTER TABLE conversations VALIDATE CONSTRAINT conversations_web_widget_id_fkey;
ALTER TABLE conversations VALIDATE CONSTRAINT conversations_channel_sender_check;
