-- One-time addresses the phone app opens in the browser (/m/handoff/<code>, MOBILE_HANDOFF_ENABLED, default off).
-- One row per address: who asked, in which workspace and for what. Only SHA-256 digests are stored, never the code or
-- the browser's hand-off cookie. Deleted a day after the address stopped working (data.retention_sweep).
-- Tenancy: forced row-level security. A member reads and adds only their own rows in the current workspace, as an admin.
-- The browser that opens the address has no sign-in, so the identity role finds the row by its digest (as for auth_sessions).
-- Additive: one new table.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270411140000_mobile_handoffs, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE mobile_handoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  -- The app's own sign-in: signing out or a password change ends the address too.
  session_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('meta_ads', 'whatsapp_signup', 'integration')),
  provider text CHECK (char_length(provider) BETWEEN 1 AND 60),
  code_hash text NOT NULL UNIQUE CHECK (code_hash ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz NOT NULL,
  -- The button on the page was pressed: the code is spent, and the browser holds the cookie with this digest.
  used_at timestamptz,
  cookie_hash text UNIQUE CHECK (cookie_hash ~ '^[a-f0-9]{64}$'),
  -- The connection was made: the cookie is spent too.
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((used_at IS NULL) = (cookie_hash IS NULL)),
  CHECK (finished_at IS NULL OR used_at IS NOT NULL)
);
CREATE INDEX mobile_handoffs_account_idx ON mobile_handoffs (account_id);
CREATE INDEX mobile_handoffs_expires_idx ON mobile_handoffs (expires_at);

ALTER TABLE mobile_handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE mobile_handoffs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON mobile_handoffs FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id());
CREATE POLICY tenant_insert ON mobile_handoffs FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id() AND app_write_allowed('admin'));
CREATE POLICY identity_auth ON mobile_handoffs FOR ALL TO bodhinox_auth USING (true) WITH CHECK (true);
REVOKE ALL ON mobile_handoffs FROM PUBLIC, bodhinox_app, bodhinox_worker, bodhinox_auth;
GRANT SELECT, INSERT ON mobile_handoffs TO bodhinox_app;
GRANT SELECT, DELETE, UPDATE (used_at, cookie_hash, finished_at) ON mobile_handoffs TO bodhinox_auth;

COMMIT;
