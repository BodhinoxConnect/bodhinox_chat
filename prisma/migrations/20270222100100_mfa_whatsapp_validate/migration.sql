-- v1.4-r: validates the checks added NOT VALID. Reads and writes continue meanwhile.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE auth_mfa_factors VALIDATE CONSTRAINT auth_mfa_factors_kind_check;
ALTER TABLE auth_mfa_challenges VALIDATE CONSTRAINT auth_mfa_challenges_channel_check;

COMMIT;
