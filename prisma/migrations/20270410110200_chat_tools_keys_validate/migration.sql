-- A01: validates the keys added NOT VALID in 20270410110010 to 20270410110120 (both tables are new and empty).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE message_stars VALIDATE CONSTRAINT message_stars_member_fkey;
ALTER TABLE message_stars VALIDATE CONSTRAINT message_stars_message_fkey;
ALTER TABLE conversation_member_state VALIDATE CONSTRAINT conversation_member_state_member_fkey;
ALTER TABLE conversation_member_state VALIDATE CONSTRAINT conversation_member_state_conversation_fkey;
COMMIT;
