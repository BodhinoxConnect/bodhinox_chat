BEGIN;
SET LOCAL lock_timeout = '5s';

-- Eight Indian languages: the workspace's language may be any of the seventeen codes in ALL_LOCALES (src/lib/i18n/locales.ts).
-- The app still offers only the four core languages plus APP_EXTRA_LOCALES. NOT VALID; 20270308900100 validates.
ALTER TABLE accounts DROP CONSTRAINT accounts_default_language_check; -- additive-exception: replaced below in this transaction by a superset check, NOT VALID
ALTER TABLE accounts ADD CONSTRAINT accounts_default_language_check
  CHECK (default_language IN ('en','es','ko','pt','hi','te','ta','kn','ml','mr','bn','gu','pa','ar','de','fr','zh')) NOT VALID;
COMMIT;
