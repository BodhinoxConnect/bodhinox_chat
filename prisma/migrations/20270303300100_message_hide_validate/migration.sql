BEGIN;
SET LOCAL lock_timeout = '5s';

-- Validate the check 20270303300000_message_hide added NOT VALID (both columns are new, so every existing row has
-- them NULL). VALIDATE takes a SHARE UPDATE EXCLUSIVE lock and does not block reads or writes.
ALTER TABLE messages VALIDATE CONSTRAINT messages_hidden_pair_check;
COMMIT;
