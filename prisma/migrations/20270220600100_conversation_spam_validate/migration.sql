-- spam-a: validates the check added NOT VALID in 20270220600000.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE conversations VALIDATE CONSTRAINT conversations_spam_reason_check;

COMMIT;
