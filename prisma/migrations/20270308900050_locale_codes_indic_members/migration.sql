BEGIN;
SET LOCAL lock_timeout = '5s';

-- The same seventeen codes for a member's own language, in its own migration so that each one locks a single table.
-- NOT VALID; 20270308900100 validates.
ALTER TABLE member_preferences DROP CONSTRAINT member_preferences_language_check; -- additive-exception: replaced below in this transaction by a superset check, NOT VALID
ALTER TABLE member_preferences ADD CONSTRAINT member_preferences_language_check
  CHECK (language IN ('en','es','ko','pt','hi','te','ta','kn','ml','mr','bn','gu','pa','ar','de','fr','zh')) NOT VALID;
COMMIT;
