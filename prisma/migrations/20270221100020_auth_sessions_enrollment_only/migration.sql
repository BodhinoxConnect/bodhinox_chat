-- v1.4-q: a session that may only set up two-step login (src/lib/auth/session.ts refuses it everywhere else).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE auth_sessions ADD COLUMN enrollment_only boolean NOT NULL DEFAULT false;

-- Same signature, owner and grants as 20270209500000_push_preview: such a session cannot open the app, so its
-- device gets no message previews either.
CREATE OR REPLACE FUNCTION crm_push_live_devices(p_user uuid) RETURNS TABLE(id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.id FROM push_subscriptions d
  JOIN auth_sessions s ON s.id = d.session_id AND s.user_id = d.user_id
  JOIN auth_users u ON u.id = s.user_id
  WHERE d.account_id = app_account_id() AND d.user_id = p_user
    AND (app_user_id() IS NULL OR app_user_id() = p_user)
    AND s.revoked_at IS NULL AND s.expires_at > now() AND NOT s.enrollment_only
    AND u.disabled_at IS NULL AND u.email_verified_at IS NOT NULL
    AND (s.mfa_verified_at IS NOT NULL
      OR NOT EXISTS (SELECT 1 FROM auth_mfa_factors f WHERE f.user_id = u.id AND f.verified_at IS NOT NULL))
$$;
REVOKE ALL ON FUNCTION crm_push_live_devices(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_push_live_devices(uuid) TO bodhinox_app, bodhinox_worker;

COMMIT;
