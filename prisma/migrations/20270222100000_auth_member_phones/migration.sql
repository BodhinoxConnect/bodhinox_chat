-- v1.4-r (two-step codes on WhatsApp; switch MFA_WHATSAPP_CODE_ENABLED, off by default).
-- One busy table per file: this file account_memberships (foreign key), 100010 auth_mfa_factors,
-- 100020 auth_mfa_challenges, 100100 validates.
--
-- auth_member_phones: the number an owner or admin allows a member to use for sign-in codes. It does nothing until
-- that member confirms it with a code (verified_at). Identity service only: app and worker never read it.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE auth_member_phones (
  account_id uuid NOT NULL,
  user_id uuid NOT NULL,
  phone text NOT NULL CHECK (phone ~ '^[1-9][0-9]{7,14}$'),
  verified_at timestamptz,
  set_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, user_id),
  FOREIGN KEY (account_id, user_id) REFERENCES account_memberships(account_id, user_id) ON DELETE CASCADE
);
ALTER TABLE auth_member_phones ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_member_phones FORCE ROW LEVEL SECURITY;
CREATE POLICY identity_auth ON auth_member_phones FOR ALL TO bodhinox_auth USING (true) WITH CHECK (true);
REVOKE ALL ON auth_member_phones FROM PUBLIC, bodhinox_app, bodhinox_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_member_phones TO bodhinox_auth;

COMMIT;
