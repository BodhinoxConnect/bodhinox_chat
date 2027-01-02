-- Backlog 62: the country an admin chose for the phone numbers in the leads of a login's first Page that come without a country
-- code. NULL = no choice: such a number is not used, as before. Further Pages have their own (meta_ad_pages.lead_country_code).
-- Members read it; only the worker writes.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270501300000_meta_ad_lead_country.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE meta_ad_connections ADD COLUMN lead_country_code text;
ALTER TABLE meta_ad_connections ADD CONSTRAINT meta_ad_connections_lead_country_check CHECK (lead_country_code ~ '^[1-9][0-9]{0,2}$') NOT VALID;
GRANT SELECT (lead_country_code) ON meta_ad_connections TO bodhinox_app;

COMMIT;
