BEGIN;
SET LOCAL lock_timeout = '5s';

-- Validate the checks 20270308900000 and 20270308900050 added NOT VALID (supersets, so every existing row passes).
-- VALIDATE takes a SHARE UPDATE EXCLUSIVE lock and does not block reads or writes.
ALTER TABLE accounts VALIDATE CONSTRAINT accounts_default_language_check;
ALTER TABLE member_preferences VALIDATE CONSTRAINT member_preferences_language_check;
COMMIT;
