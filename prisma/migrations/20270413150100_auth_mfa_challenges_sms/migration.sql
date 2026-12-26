-- v2.3-c: a code sent by SMS. target_hash and delivery_unclear mean the same as for a code on WhatsApp.
-- The list is the one of 20270222100020_mfa_whatsapp_challenge plus 'sms', so every row passes. NOT VALID here, validated in 20270413150400.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413150100_auth_mfa_challenges_sms.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE auth_mfa_challenges DROP CONSTRAINT auth_mfa_challenges_channel_check; -- additive-exception: widened to a superset
ALTER TABLE auth_mfa_challenges ADD CONSTRAINT auth_mfa_challenges_channel_check CHECK (channel IN ('email', 'whatsapp', 'sms')) NOT VALID;

COMMIT;
