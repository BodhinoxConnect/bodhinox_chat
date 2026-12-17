-- v1.4-r: a second step can be a code on WhatsApp. The confirmed number is copied onto the person's factor, which is
-- shared by all their workspaces. whatsapp_account_id is the workspace it was confirmed through, without a foreign key
-- on purpose: the factor outlives that workspace.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE auth_mfa_factors ADD COLUMN whatsapp_phone text;
ALTER TABLE auth_mfa_factors ADD COLUMN whatsapp_account_id uuid;
ALTER TABLE auth_mfa_factors DROP CONSTRAINT auth_mfa_factors_kind_check; -- additive-exception: widened to a superset
ALTER TABLE auth_mfa_factors ADD CONSTRAINT auth_mfa_factors_kind_check CHECK (kind IN ('totp', 'email', 'whatsapp')) NOT VALID;

COMMIT;
