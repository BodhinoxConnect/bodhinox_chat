-- v2.3-c: a second step can be a code by SMS (MFA_SMS_CODE_ENABLED, off by default). The confirmed number stays in whatsapp_phone and
-- whatsapp_account_id: they hold the person's confirmed login phone, whichever way its codes go.
-- The list is the one of 20270222100010_mfa_whatsapp_factor plus 'sms', so every row passes. NOT VALID here, validated in 20270413150400.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413150000_auth_mfa_factors_sms.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE auth_mfa_factors DROP CONSTRAINT auth_mfa_factors_kind_check; -- additive-exception: widened to a superset
ALTER TABLE auth_mfa_factors ADD CONSTRAINT auth_mfa_factors_kind_check CHECK (kind IN ('totp', 'email', 'whatsapp', 'sms')) NOT VALID;

COMMIT;
