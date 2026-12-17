-- v1.4-q: validates the checks added NOT VALID. Reads and writes continue meanwhile.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE auth_mfa_factors VALIDATE CONSTRAINT auth_mfa_factors_kind_check;
ALTER TABLE account_security_settings VALIDATE CONSTRAINT account_security_settings_mfa_from_check;

COMMIT;
