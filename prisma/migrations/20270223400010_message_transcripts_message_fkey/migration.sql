-- v1.5-a: a transcript belongs to a message of the same workspace and goes with it. Alone in its file: it briefly blocks
-- writes to messages, and one transaction must never hold locks on two of these busy tables.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE message_transcripts ADD CONSTRAINT message_transcripts_message_fkey FOREIGN KEY (account_id, message_id)
  REFERENCES messages(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270223400100

COMMIT;
