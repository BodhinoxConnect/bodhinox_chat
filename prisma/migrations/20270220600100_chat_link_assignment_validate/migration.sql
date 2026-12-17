-- v1.3-k: validates the checks added NOT VALID in 20270220600000 (every row has a null assign_to and the default mode).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE chat_links VALIDATE CONSTRAINT chat_links_assign_to_check;
ALTER TABLE chat_links VALIDATE CONSTRAINT chat_links_assign_mode_check;

COMMIT;
