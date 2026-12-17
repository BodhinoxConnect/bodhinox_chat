-- v1.4-q: the owner's rule "Require two-step login for everyone". require_mfa_from: the end of the 7-day grace.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE account_security_settings ADD COLUMN require_mfa boolean NOT NULL DEFAULT false;
ALTER TABLE account_security_settings ADD COLUMN require_mfa_from timestamptz;
ALTER TABLE account_security_settings ADD COLUMN mfa_allow_email boolean NOT NULL DEFAULT true;
ALTER TABLE account_security_settings ADD CONSTRAINT account_security_settings_mfa_from_check
  CHECK (NOT require_mfa OR require_mfa_from IS NOT NULL) NOT VALID;

COMMIT;
