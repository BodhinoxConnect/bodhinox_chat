-- v1.4-r: a code sent on WhatsApp. target_hash is a keyed hash of the number it went to, so it can never confirm
-- another one. delivery_unclear: NULL while a WhatsApp message is being sent, then whether Meta gave no clear answer;
-- the code still works, and is never sent again by itself.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE auth_mfa_challenges ADD COLUMN target_hash text;
ALTER TABLE auth_mfa_challenges ADD COLUMN delivery_unclear boolean DEFAULT false;
ALTER TABLE auth_mfa_challenges DROP CONSTRAINT auth_mfa_challenges_channel_check; -- additive-exception: widened to a superset
ALTER TABLE auth_mfa_challenges ADD CONSTRAINT auth_mfa_challenges_channel_check CHECK (channel IN ('email', 'whatsapp')) NOT VALID;

COMMIT;
