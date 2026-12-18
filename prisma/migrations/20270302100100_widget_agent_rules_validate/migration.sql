-- v1.5-j: validate the last_page_url length check added NOT VALID in 20270302100000_widget_agent_rules.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE web_chat_sessions VALIDATE CONSTRAINT web_chat_sessions_last_page_url_check;

COMMIT;
