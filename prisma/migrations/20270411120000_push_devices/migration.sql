-- Phone push, part 1: the phones that may get alerts (switch PHONE_PUSH_ENABLED, off by default). Nothing is sent yet.
--
-- One row per push token, across all workspaces, tied to the sign-in session that registered it (one phone per
-- session). token_enc is encrypted by the app (ENCRYPTION_KEY) and never readable by bodhinox_app; token_hash is
-- its SHA-256, for lookup only.
--
-- Row rules: a member reads, changes and removes only their own rows in the current workspace and cannot add one.
-- The worker role sees the current workspace's rows, plus the one row whose token hash the transaction names
-- (app.push_token_hash): that is how a phone moves to the member who registered it last.
--
-- Additive: one new table and one function. The links to the membership and to the session are in the next two
-- files, so each file locks one table that is in use.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270411120000_push_devices, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE push_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  session_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform IN ('android', 'ios')),
  token_enc text NOT NULL CHECK (char_length(token_enc) BETWEEN 1 AND 10000),
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  name text CHECK (char_length(name) BETWEEN 1 AND 80),
  app_version text CHECK (char_length(app_version) BETWEEN 1 AND 40),
  enabled boolean NOT NULL DEFAULT true,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (token_hash),
  UNIQUE (session_id)
);
CREATE INDEX push_devices_member_idx ON push_devices (account_id, user_id);

ALTER TABLE push_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE push_devices FORCE ROW LEVEL SECURITY;
CREATE POLICY own_rows ON push_devices FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id())
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id());
CREATE POLICY worker_rows ON push_devices FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY worker_named_token_read ON push_devices FOR SELECT TO bodhinox_worker
  USING (token_hash = current_setting('app.push_token_hash', true));
CREATE POLICY worker_named_token_delete ON push_devices FOR DELETE TO bodhinox_worker
  USING (token_hash = current_setting('app.push_token_hash', true));

GRANT SELECT (id, account_id, user_id, session_id, platform, token_hash, name, app_version, enabled, last_seen_at, created_at),
  UPDATE (session_id, platform, name, app_version, enabled, last_seen_at), DELETE ON push_devices TO bodhinox_app;
GRANT SELECT, INSERT, DELETE ON push_devices TO bodhinox_worker;

-- FORCE RLS binds the definers of this and the later file too; a superuser or BYPASSRLS owner needs no policy.
DO $$ BEGIN
  IF (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN RETURN; END IF;
  EXECUTE format('CREATE POLICY push_devices_owner ON push_devices FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- The first step of every registration, as the signed-in member: true when the session is still live in the current
-- workspace. It stays locked until the transaction ends, so a sign-out at the same moment either refuses the
-- registration or removes the phone after it. It also drops what this registration replaces: the session's phone under
-- an older token, and the member's phones here whose session has expired.
CREATE FUNCTION crm_claim_phone_session(p_session uuid, p_token_hash text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  PERFORM 1 FROM auth_sessions s
  WHERE s.id = p_session AND s.user_id = app_user_id() AND s.account_id = app_account_id()
    AND s.revoked_at IS NULL AND s.expires_at > now()
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  DELETE FROM push_devices d WHERE d.session_id = p_session AND d.token_hash <> p_token_hash;
  DELETE FROM push_devices d USING auth_sessions s
  WHERE d.account_id = app_account_id() AND d.user_id = app_user_id() AND d.token_hash <> p_token_hash
    AND s.id = d.session_id AND s.expires_at <= now();
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION crm_claim_phone_session(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_claim_phone_session(uuid, text) TO bodhinox_app, bodhinox_worker;

COMMIT;
