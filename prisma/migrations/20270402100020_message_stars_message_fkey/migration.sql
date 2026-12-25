-- A01: a star belongs to a message of the same workspace and goes with it. Alone in its file: it briefly blocks writes to messages,
-- and one transaction must never hold locks on two busy tables.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE message_stars ADD CONSTRAINT message_stars_message_fkey FOREIGN KEY (account_id, message_id)
  REFERENCES messages(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270402100200

COMMIT;
