BEGIN;
SET LOCAL lock_timeout = '5s';

-- v1.1-m: the interface language may be any of the nine codes in ALL_LOCALES (src/lib/i18n/locales.ts). The app still
-- offers only the four core languages plus APP_EXTRA_LOCALES. NOT VALID; 20270213400100 validates.
ALTER TABLE accounts DROP CONSTRAINT accounts_default_language_check; -- additive-exception: replaced below in this transaction by a superset check, NOT VALID
ALTER TABLE accounts ADD CONSTRAINT accounts_default_language_check
  CHECK (default_language IN ('en','es','ko','pt','hi','ar','de','fr','zh')) NOT VALID;
ALTER TABLE member_preferences DROP CONSTRAINT member_preferences_language_check; -- additive-exception: replaced below in this transaction by a superset check, NOT VALID
ALTER TABLE member_preferences ADD CONSTRAINT member_preferences_language_check
  CHECK (language IN ('en','es','ko','pt','hi','ar','de','fr','zh')) NOT VALID;
COMMIT;
