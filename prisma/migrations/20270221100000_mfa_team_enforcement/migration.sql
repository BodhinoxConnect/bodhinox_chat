-- v1.4-q (two-step login required for the team, codes by email; switch MFA_TEAM_ENFORCEMENT_ENABLED, off by default).
-- One busy table per file, so no file holds a lock on one sign-in table while it waits for another:
--   this file auth_users (foreign key), 100010 auth_mfa_factors, 100020 auth_sessions,
--   100030 account_security_settings, 100040 the platform function, 100100 validates.
--
-- auth_mfa_challenges: one row per emailed code (keyed hash only). Identity service only. At most five tries.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE auth_mfa_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  channel text NOT NULL DEFAULT 'email' CONSTRAINT auth_mfa_challenges_channel_check CHECK (channel IN ('email')),
  code_hash text NOT NULL CHECK (char_length(code_hash) = 64),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_mfa_challenges_user_idx ON auth_mfa_challenges(user_id, created_at DESC);
CREATE INDEX auth_mfa_challenges_expires_idx ON auth_mfa_challenges(expires_at);
ALTER TABLE auth_mfa_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_mfa_challenges FORCE ROW LEVEL SECURITY;
CREATE POLICY identity_auth ON auth_mfa_challenges FOR ALL TO bodhinox_auth USING (true) WITH CHECK (true);
-- crm_platform_reset_member_mfa runs as the table owner, which forced row level security covers too; a superuser or
-- BYPASSRLS owner needs no policy.
DO $$ BEGIN -- additive-exception: owner-only policy on a table created in this file; skipped for a superuser owner
  IF (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN RETURN; END IF;
  EXECUTE format('CREATE POLICY auth_mfa_challenges_owner ON auth_mfa_challenges FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;
REVOKE ALL ON auth_mfa_challenges FROM PUBLIC, bodhinox_app, bodhinox_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_mfa_challenges TO bodhinox_auth;

COMMIT;
