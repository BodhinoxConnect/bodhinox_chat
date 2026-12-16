-- v1.1-k (push alerts that show the name and message, switch PUSH_PREVIEW_ENABLED, off by default).
--
-- notification_push_queue.conversation_id: the chat an entry is about, so the worker can build its alert
--   even when the member has no in-app row. Nullable, no foreign key: entries are short-lived and every
--   read filters by account_id. Written whatever the switch says; read only to build previews.
-- member_preferences.push_preview: the member's own choice to show names and messages in alerts.
-- workspace_inbox_settings.push_preview_forbidden: owners and admins can forbid it for everyone.
--
-- push_subscriptions.session_id: the signed-in session that last used this browser. Names and messages go
--   only to a device whose session is still live (crm_push_live_devices); a device with none, like every row
--   stored before this migration, gets the generic alert. No foreign key: a deleted session is not live.
--
-- Additive: two nullable columns and two constant defaults (no table rewrite). The tables' forced RLS
-- policies and table-level grants (20261102120000, 20261123013000) already cover the new columns.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE notification_push_queue ADD COLUMN conversation_id uuid;
ALTER TABLE member_preferences ADD COLUMN push_preview boolean NOT NULL DEFAULT false;
ALTER TABLE workspace_inbox_settings ADD COLUMN push_preview_forbidden boolean NOT NULL DEFAULT false;
ALTER TABLE push_subscriptions ADD COLUMN session_id uuid;

-- FORCE RLS binds the definers below too; a superuser or BYPASSRLS owner needs no policy.
DO $$ BEGIN -- additive-exception: owner-only policy for the two push definers; skipped for a superuser owner
  IF (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN RETURN; END IF;
  EXECUTE format('CREATE POLICY push_device_owner ON push_subscriptions FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- This browser now belongs to the signed-in member's session: their own rows for the endpoint take it, in
-- every workspace, and anyone else's rows for the same browser lose theirs (generic alerts only). It never
-- adds a row. The endpoint is a secret only that browser and this table hold.
CREATE FUNCTION crm_claim_push_device(p_endpoint text, p_session uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  UPDATE push_subscriptions d SET session_id = CASE WHEN d.user_id = app_user_id() THEN p_session END
  WHERE app_user_id() IS NOT NULL AND d.endpoint = p_endpoint
    AND d.session_id IS DISTINCT FROM CASE WHEN d.user_id = app_user_id() THEN p_session END
$$;
REVOKE ALL ON FUNCTION crm_claim_push_device(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_claim_push_device(text, uuid) TO bodhinox_app;

-- A member's devices in the current workspace whose session could still open the app (the same rules as
-- src/lib/auth/session.ts). Ids only. A signed-in caller can ask only about themselves.
CREATE FUNCTION crm_push_live_devices(p_user uuid) RETURNS TABLE(id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.id FROM push_subscriptions d
  JOIN auth_sessions s ON s.id = d.session_id AND s.user_id = d.user_id
  JOIN auth_users u ON u.id = s.user_id
  WHERE d.account_id = app_account_id() AND d.user_id = p_user
    AND (app_user_id() IS NULL OR app_user_id() = p_user)
    AND s.revoked_at IS NULL AND s.expires_at > now()
    AND u.disabled_at IS NULL AND u.email_verified_at IS NOT NULL
    AND (s.mfa_verified_at IS NOT NULL
      OR NOT EXISTS (SELECT 1 FROM auth_mfa_factors f WHERE f.user_id = u.id AND f.verified_at IS NOT NULL))
$$;
REVOKE ALL ON FUNCTION crm_push_live_devices(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_push_live_devices(uuid) TO bodhinox_app, bodhinox_worker;

COMMIT;
