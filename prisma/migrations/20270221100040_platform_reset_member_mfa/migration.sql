-- v1.4-q: break-glass for a member who lost their second step. A platform super admin removes it; every session of
-- that person ends. One row in the platform trail and one in the workspace's audit log.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION crm_platform_reset_member_mfa(p_account uuid, p_user uuid, p_admin_email text, p_reason text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_actor text := lower(btrim(p_admin_email)); v_reason text := btrim(p_reason); v_audit uuid;
BEGIN
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF v_reason IS NULL OR char_length(v_reason) < 10 OR char_length(v_reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM account_memberships m WHERE m.account_id = p_account AND m.user_id = p_user) THEN
    RETURN jsonb_build_object('changed', false, 'code', 'not_member');
  END IF;
  -- The user row first, as sign-in does: no session can be created while this runs.
  PERFORM 1 FROM auth_users u WHERE u.id = p_user FOR UPDATE;
  DELETE FROM auth_mfa_factors f WHERE f.user_id = p_user;
  IF NOT FOUND THEN RETURN jsonb_build_object('changed', false); END IF;
  DELETE FROM auth_mfa_challenges c WHERE c.user_id = p_user;
  UPDATE auth_sessions s SET revoked_at = COALESCE(s.revoked_at, now()) WHERE s.user_id = p_user;
  INSERT INTO platform_audit_log(admin_email, action, target_account_id, target_ref, reason, detail)
    VALUES (v_actor, 'member.mfa_reset', p_account, p_user::text, v_reason, '{}'::jsonb)
    RETURNING id INTO v_audit;
  INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES (p_account, NULL, 'platform.member_mfa_reset', p_user::text,
      jsonb_build_object('platform_admin_email', v_actor, 'platform_audit_id', v_audit, 'reason', v_reason));
  RETURN jsonb_build_object('changed', true);
END $$;
REVOKE ALL ON FUNCTION crm_platform_reset_member_mfa(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_reset_member_mfa(uuid, uuid, text, text) TO bodhinox_platform;

COMMIT;
