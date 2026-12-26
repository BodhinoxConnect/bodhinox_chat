-- Phone push, part 2 (switch PHONE_PUSH_SEND_ENABLED, off by default): which phones may be sent to, and the last
-- failure of each. last_error_code is Firebase's code word or our own, never a token or a message. A phone whose token
-- Firebase calls dead ('UNREGISTERED') stays in the member's list and gets nothing until it registers again, which
-- clears the failure: that is why the app role may write the two columns too (its row rules keep it to own phones).
--
-- Additive: two nullable columns, grants on these two only, one function.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270411150002_phone_push_devices, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE push_devices
  ADD COLUMN last_error_code text CHECK (last_error_code ~ '^[A-Z0-9_]{1,60}$'),
  ADD COLUMN failed_at timestamptz;
GRANT UPDATE (last_error_code, failed_at) ON push_devices TO bodhinox_worker, bodhinox_app;

-- The member's phones in the current workspace that may get an alert now: turned on, token not dead, and signed in just as
-- crm_push_live_devices asks of a browser. The worker role cannot read auth_sessions. The session must also be in the
-- phone's workspace: a phone that went to another workspace but could not say so yet gets nothing.
CREATE FUNCTION crm_push_live_phones(p_user uuid) RETURNS TABLE(id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.id FROM push_devices d
  JOIN auth_sessions s ON s.id = d.session_id AND s.user_id = d.user_id AND s.account_id = d.account_id
  JOIN auth_users u ON u.id = s.user_id
  WHERE d.account_id = app_account_id() AND d.user_id = p_user AND d.enabled
    AND d.last_error_code IS DISTINCT FROM 'UNREGISTERED'
    AND s.revoked_at IS NULL AND s.expires_at > now() AND NOT s.enrollment_only
    AND u.disabled_at IS NULL AND u.email_verified_at IS NOT NULL
    AND (s.mfa_verified_at IS NOT NULL
      OR NOT EXISTS (SELECT 1 FROM auth_mfa_factors f WHERE f.user_id = u.id AND f.verified_at IS NOT NULL))
$$;
REVOKE ALL ON FUNCTION crm_push_live_phones(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_push_live_phones(uuid) TO bodhinox_worker;

COMMIT;
