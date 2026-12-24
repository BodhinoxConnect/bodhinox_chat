-- v1.5-j: web_chat_sessions.last_page_url, the newest page of a reused visit (origin + path), written only while
-- WEBCHAT_AI_ENABLED is on. Its own migration so one transaction locks one busy table (web_chat_sessions).
-- Additive: a nullable column; its length check is NOT VALID here and validated in 20270302100100.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE web_chat_sessions ADD COLUMN last_page_url text;
ALTER TABLE web_chat_sessions ADD CONSTRAINT web_chat_sessions_last_page_url_check
  CHECK (last_page_url IS NULL OR char_length(last_page_url) <= 2048) NOT VALID;

COMMIT;
