-- v1.5-j: validate the last_page_url length check added NOT VALID in 20270302100010_web_chat_sessions_last_page_url.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE web_chat_sessions VALIDATE CONSTRAINT web_chat_sessions_last_page_url_check;

COMMIT;
