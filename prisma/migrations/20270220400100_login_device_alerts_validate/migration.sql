-- v1.4-p: validates the constraints added NOT VALID in 20270220400020 and 20270220400030.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE auth_verifications VALIDATE CONSTRAINT auth_verifications_purpose_check;
ALTER TABLE auth_sessions VALIDATE CONSTRAINT auth_sessions_country_check;
ALTER TABLE auth_sessions VALIDATE CONSTRAINT auth_sessions_device_id_fkey;

COMMIT;
