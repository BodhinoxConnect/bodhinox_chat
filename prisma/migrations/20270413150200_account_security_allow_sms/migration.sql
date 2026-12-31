-- v2.3-c: the owner may refuse codes by SMS for the whole team. It counts only while sent codes are allowed at all (mfa_allow_email).
-- The grants of account_security_settings are for the whole table, so they cover the new column as they cover mfa_allow_email.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413150200_account_security_allow_sms.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE account_security_settings ADD COLUMN mfa_allow_sms boolean NOT NULL DEFAULT true;

COMMIT;
