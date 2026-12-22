-- v2.2-d: validates the five keys of tickets added NOT VALID in 20270315100100 to 20270315100500 (the table is new and empty).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE tickets VALIDATE CONSTRAINT tickets_contact_fkey;
ALTER TABLE tickets VALIDATE CONSTRAINT tickets_conversation_fkey;
ALTER TABLE tickets VALIDATE CONSTRAINT tickets_message_fkey;
ALTER TABLE tickets VALIDATE CONSTRAINT tickets_assignee_fkey;
ALTER TABLE tickets VALIDATE CONSTRAINT tickets_team_fkey;
COMMIT;
