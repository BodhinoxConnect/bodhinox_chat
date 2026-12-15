-- v1.2-w5: validates the typed_phone check added NOT VALID in 20270208200000 (SHARE UPDATE EXCLUSIVE,
-- reads and writes go on).
SET LOCAL lock_timeout = '5s';

ALTER TABLE web_chat_sessions VALIDATE CONSTRAINT web_chat_sessions_typed_phone_check;
