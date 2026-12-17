-- v1.4-q: what the second step is. An 'email' factor has an empty secret. pending_*: an authenticator being set up
-- by someone who uses email codes; the email factor keeps working until it is confirmed.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE auth_mfa_factors ADD COLUMN kind text NOT NULL DEFAULT 'totp';
ALTER TABLE auth_mfa_factors ADD COLUMN pending_secret_encrypted text;
ALTER TABLE auth_mfa_factors ADD COLUMN pending_created_at timestamptz;
ALTER TABLE auth_mfa_factors ADD CONSTRAINT auth_mfa_factors_kind_check CHECK (kind IN ('totp', 'email')) NOT VALID;

COMMIT;
