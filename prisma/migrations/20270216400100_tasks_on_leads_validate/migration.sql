-- v1.3-h: validates the checks and keys added NOT VALID in 20270216400000 to 20270216400030 (reads the tables, writes do not wait).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE tasks VALIDATE CONSTRAINT tasks_note_check;
ALTER TABLE tasks VALIDATE CONSTRAINT tasks_kind_check;
ALTER TABLE tasks VALIDATE CONSTRAINT tasks_about_chat_check;
ALTER TABLE tasks VALIDATE CONSTRAINT tasks_deal_fkey;
ALTER TABLE tasks VALIDATE CONSTRAINT tasks_conversation_fkey;
ALTER TABLE tasks VALIDATE CONSTRAINT tasks_message_fkey;

COMMIT;
