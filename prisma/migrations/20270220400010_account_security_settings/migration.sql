-- v1.4-p: account_security_settings, one row per workspace that saved its security settings. Owners write it.
BEGIN;
SET LOCAL lock_timeout = '5s';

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

COMMIT;
