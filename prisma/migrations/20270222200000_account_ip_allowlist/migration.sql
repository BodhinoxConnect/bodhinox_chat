-- v1.4-s: account_ip_allowlist, one row per workspace that saved a list of addresses its members may sign in from.
-- Owners write it, the identity role reads it at sign-in and on requests. crm_platform_disable_ip_allowlist is the
-- break-glass: a platform super admin turns a list off, the entries stay.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE account_ip_allowlist (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  apply_to_api_keys boolean NOT NULL DEFAULT false,
  entries jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  CONSTRAINT account_ip_allowlist_entries_check CHECK (
    CASE WHEN jsonb_typeof(entries) = 'array'
      THEN jsonb_array_length(entries) <= 50 AND (NOT enabled OR jsonb_array_length(entries) >= 1)
      ELSE false END)
);
ALTER TABLE account_ip_allowlist ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_ip_allowlist FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON account_ip_allowlist FOR SELECT TO bodhinox_app USING (account_id = app_account_id());
CREATE POLICY tenant_write ON account_ip_allowlist FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('owner'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('owner'));
-- Sign-in and session checks read the list before there is a workspace context.
CREATE POLICY identity_read ON account_ip_allowlist FOR SELECT TO bodhinox_auth USING (true);
-- FORCE RLS binds the definer of the function below too.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY ip_allowlist_migration_owner ON account_ip_allowlist FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;
REVOKE ALL ON account_ip_allowlist FROM PUBLIC, bodhinox_app, bodhinox_worker, bodhinox_auth;
GRANT SELECT, INSERT, UPDATE ON account_ip_allowlist TO bodhinox_app;
GRANT SELECT ON account_ip_allowlist TO bodhinox_auth;

CREATE FUNCTION crm_platform_disable_ip_allowlist(p_account uuid, p_admin_email text, p_reason text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_actor text := lower(btrim(p_admin_email)); v_reason text := btrim(p_reason); v_count integer; v_audit uuid;
BEGIN
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF v_reason IS NULL OR char_length(v_reason) < 10 OR char_length(v_reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = p_account) THEN RAISE EXCEPTION 'unknown_account' USING ERRCODE = '22023'; END IF;
  UPDATE account_ip_allowlist l SET enabled = false, updated_at = now(), updated_by = NULL
    WHERE l.account_id = p_account AND l.enabled RETURNING jsonb_array_length(l.entries) INTO v_count;
  IF NOT FOUND THEN RETURN jsonb_build_object('changed', false); END IF;
  INSERT INTO platform_audit_log(admin_email, action, target_account_id, target_ref, reason, detail)
    VALUES (v_actor, 'ip_allowlist.disabled', p_account, p_account::text, v_reason, jsonb_build_object('entries', v_count))
    RETURNING id INTO v_audit;
  INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES (p_account, NULL, 'platform.ip_allowlist_disabled', p_account::text,
      jsonb_build_object('platform_admin_email', v_actor, 'platform_audit_id', v_audit, 'reason', v_reason));
  RETURN jsonb_build_object('changed', true);
END $$;
REVOKE ALL ON FUNCTION crm_platform_disable_ip_allowlist(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_disable_ip_allowlist(uuid, text, text) TO bodhinox_platform;

COMMIT;
