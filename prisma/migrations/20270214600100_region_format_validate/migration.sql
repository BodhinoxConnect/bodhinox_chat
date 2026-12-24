BEGIN;
SET LOCAL lock_timeout = '5s';

-- Validate the checks 20270214600000_region_format added NOT VALID (both columns are new, so every row passes).
-- VALIDATE takes a SHARE UPDATE EXCLUSIVE lock and does not block reads or writes.
ALTER TABLE accounts VALIDATE CONSTRAINT accounts_region_format_check;
ALTER TABLE member_preferences VALIDATE CONSTRAINT member_preferences_region_format_check;
COMMIT;
