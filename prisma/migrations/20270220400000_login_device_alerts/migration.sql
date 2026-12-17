-- v1.4-p (new-device sign-in alerts and approval, switch LOGIN_DEVICE_ALERTS_ENABLED, off by default).
--
-- auth_known_devices: one row per person and browser (hash of a random device cookie). Identity service only;
--   no IP address is kept here. approved_at: confirmed by emailed link. alert_claimed_at: the alert email was
--   taken by the worker (claimed before sending). blocked_at: "This wasn't me".
-- account_security_settings: one row per workspace that saved its security settings. Owners write it.
-- auth_sessions.ip, country, device_id: the address and browser a session was created from; gone with the session.
-- auth_verifications: two more link purposes, device_approve (10 minutes) and device_block (24 hours).
--
-- Additive: new tables, nullable columns, constraints NOT VALID (validated in 20270220400100).
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE auth_known_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  device_hash text NOT NULL CHECK (char_length(device_hash) BETWEEN 32 AND 128),
  user_agent text CHECK (char_length(user_agent) <= 512),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  alert_claimed_at timestamptz,
  blocked_at timestamptz,
  UNIQUE (user_id, device_hash)
);
CREATE INDEX auth_known_devices_last_seen_idx ON auth_known_devices(last_seen_at);
ALTER TABLE auth_known_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_known_devices FORCE ROW LEVEL SECURITY;
CREATE POLICY identity_auth ON auth_known_devices FOR ALL TO bodhinox_auth USING (true) WITH CHECK (true);
REVOKE ALL ON auth_known_devices FROM PUBLIC, bodhinox_app, bodhinox_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_known_devices TO bodhinox_auth;

CREATE TABLE account_security_settings (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  approve_new_devices boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid
);
ALTER TABLE account_security_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_security_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON account_security_settings FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON account_security_settings FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('owner'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('owner'));
-- Sign-in reads the setting before there is a workspace context.
CREATE POLICY identity_read ON account_security_settings FOR SELECT TO bodhinox_auth USING (true);
REVOKE ALL ON account_security_settings FROM PUBLIC, bodhinox_app, bodhinox_worker, bodhinox_auth;
GRANT SELECT, INSERT, UPDATE ON account_security_settings TO bodhinox_app;
GRANT SELECT ON account_security_settings TO bodhinox_auth, bodhinox_worker;

ALTER TABLE auth_sessions ADD COLUMN ip inet;
ALTER TABLE auth_sessions ADD COLUMN country text;
ALTER TABLE auth_sessions ADD COLUMN device_id uuid;
ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_country_check CHECK (country ~ '^[A-Z]{2}$') NOT VALID;
ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_device_id_fkey
  FOREIGN KEY (device_id) REFERENCES auth_known_devices(id) ON DELETE SET NULL NOT VALID;

ALTER TABLE auth_verifications DROP CONSTRAINT auth_verifications_purpose_check; -- additive-exception: re-added below with every earlier value
ALTER TABLE auth_verifications ADD CONSTRAINT auth_verifications_purpose_check
  CHECK (purpose IN ('verify','reset','change_email','device_approve','device_block')) NOT VALID;

COMMIT;
