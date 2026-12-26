-- v2.3-c: validates what 20270413150000, 20270413150100 and 20270413150350 added NOT VALID. Reads and writes continue during each scan;
-- every existing row passed the narrower checks, and the new column is empty.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413150400_sms_codes_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE auth_mfa_factors VALIDATE CONSTRAINT auth_mfa_factors_kind_check;
ALTER TABLE auth_mfa_challenges VALIDATE CONSTRAINT auth_mfa_challenges_channel_check;
ALTER TABLE shop_storefronts VALIDATE CONSTRAINT shop_storefronts_otp_sms_template_fkey;

COMMIT;
