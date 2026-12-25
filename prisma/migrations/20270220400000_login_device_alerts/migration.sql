-- v1.4-p (new-device sign-in alerts and approval, switch LOGIN_DEVICE_ALERTS_ENABLED, off by default).
-- One busy table per file, so no file holds a lock on one sign-in table while it waits for another:
--   this file auth_users (foreign key), 400010 accounts (foreign key), 400020 auth_sessions,
--   400030 auth_verifications, 400100 validates.
--
-- auth_known_devices: one row per person and browser (hash of a random device cookie). Identity service only;
--   no IP address is kept here. approved_at: confirmed by emailed link. alert_claimed_at: the alert email was
--   taken by the worker (claimed before sending). blocked_at: "This wasn't me".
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

COMMIT;
