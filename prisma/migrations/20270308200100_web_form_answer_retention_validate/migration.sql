BEGIN;
SET LOCAL lock_timeout = '5s';

-- fix-b: every existing row holds the default (180), so this only reads.
ALTER TABLE accounts VALIDATE CONSTRAINT accounts_web_form_answer_retention_check;
COMMIT;
