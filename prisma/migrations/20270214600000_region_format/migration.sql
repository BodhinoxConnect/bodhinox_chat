BEGIN;
SET LOCAL lock_timeout = '5s';

-- v1.1-q: region format (dates, times, numbers, currency, week start) of a workspace and, optionally, of one member.
-- NULL = formats follow the interface language, as before. The check covers the tag's shape only; the app's
-- allow-list (src/lib/format/region.ts) decides which tags it accepts. Validated in the next migration.
ALTER TABLE accounts ADD COLUMN region_format text;
ALTER TABLE accounts ADD CONSTRAINT accounts_region_format_check
  CHECK (region_format IS NULL OR region_format ~ '^[a-z]{2,3}-[A-Z]{2}$') NOT VALID;
ALTER TABLE member_preferences ADD COLUMN region_format text;
ALTER TABLE member_preferences ADD CONSTRAINT member_preferences_region_format_check
  CHECK (region_format IS NULL OR region_format ~ '^[a-z]{2,3}-[A-Z]{2}$') NOT VALID;
COMMIT;
