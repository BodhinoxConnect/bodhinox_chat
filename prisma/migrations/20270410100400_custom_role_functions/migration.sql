-- v3.2-a: the SQL side of custom roles.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Is this feature turned off for the member? Without a custom role: the workspace's restriction of p_role, as before.
-- With one: the restrictions of its base role, and the role's own list. A custom role that cannot be read blocks.
-- It only takes away: the caller still checks the role's own ceiling. Never for the owner.
CREATE FUNCTION member_feature_blocked(p_account uuid, p_user uuid, p_role text, p_permission text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT p_role IS DISTINCT FROM 'owner' AND COALESCE(
    (SELECT cr.id IS NULL OR p_permission = ANY(cr.restricted_permissions)
        OR EXISTS (SELECT 1 FROM role_permission_restrictions r
          WHERE r.account_id = p_account AND r.role = cr.base_role AND r.permission = p_permission)
      FROM account_memberships m LEFT JOIN account_roles cr ON cr.account_id = m.account_id AND cr.id = m.custom_role_id
      WHERE m.account_id = p_account AND m.user_id = p_user AND m.custom_role_id IS NOT NULL),
    EXISTS (SELECT 1 FROM role_permission_restrictions r
      WHERE r.account_id = p_account AND r.role = p_role AND r.permission = p_permission))
$$;
REVOKE ALL ON FUNCTION member_feature_blocked(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION member_feature_blocked(uuid, uuid, text, text) TO bodhinox_app, bodhinox_worker;

-- As before, and false on every channel when the member's custom role has no access to chats.
CREATE OR REPLACE FUNCTION member_channel_allows(p_account uuid, p_user uuid, p_role text, p_channel text,
  p_whatsapp_config uuid, p_instagram_account uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT NOT EXISTS (SELECT 1 FROM account_memberships m JOIN account_roles cr ON cr.account_id=m.account_id AND cr.id=m.custom_role_id
      WHERE m.account_id=p_account AND m.user_id=p_user AND cr.access->>'chats'='none')
    AND (COALESCE(p_role, 'owner') NOT IN ('agent','viewer')
    OR NOT EXISTS (SELECT 1 FROM member_channel_scopes s WHERE s.account_id=p_account AND s.user_id=p_user)
    OR CASE WHEN p_channel='webchat'
      THEN EXISTS (SELECT 1 FROM member_channel_scopes s WHERE s.account_id=p_account AND s.user_id=p_user AND s.webchat)
      ELSE EXISTS (SELECT 1 FROM member_channel_grants g WHERE g.account_id=p_account AND g.user_id=p_user
        AND CASE WHEN p_channel='instagram' THEN g.instagram_account_id=p_instagram_account
                 ELSE g.whatsapp_config_id=p_whatsapp_config END)
    END)
$$;

-- Lock-out support: a platform super admin takes a member's custom role away. The member keeps the standing role (agent or
-- viewer) as a plain role: never above agent, but it can open areas the custom role had closed. Their sessions in this
-- workspace end. One row in the platform trail and one in the workspace's audit log.
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY custom_role_owner_update ON account_memberships FOR UPDATE TO %I USING (true) WITH CHECK (custom_role_id IS NULL)', current_user); -- additive-exception: owner-only policy for crm_platform_clear_custom_role, skipped for a superuser owner
  END IF;
END $$;
CREATE FUNCTION crm_platform_clear_custom_role(p_account uuid, p_user uuid, p_admin_email text, p_reason text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_actor text := lower(btrim(p_admin_email)); v_reason text := btrim(p_reason); v_audit uuid; v_role text; v_custom uuid;
BEGIN
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF v_reason IS NULL OR char_length(v_reason) < 10 OR char_length(v_reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  SELECT m.role, m.custom_role_id INTO v_role, v_custom FROM account_memberships m
    WHERE m.account_id = p_account AND m.user_id = p_user FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('changed', false, 'code', 'not_member'); END IF;
  IF v_custom IS NULL THEN RETURN jsonb_build_object('changed', false); END IF;
  UPDATE account_memberships m SET custom_role_id = NULL WHERE m.account_id = p_account AND m.user_id = p_user;
  UPDATE auth_sessions s SET revoked_at = now() WHERE s.account_id = p_account AND s.user_id = p_user AND s.revoked_at IS NULL;
  INSERT INTO platform_audit_log(admin_email, action, target_account_id, target_ref, reason, detail)
    VALUES (v_actor, 'member.custom_role_cleared', p_account, p_user::text, v_reason, jsonb_build_object('custom_role_id', v_custom, 'role', v_role))
    RETURNING id INTO v_audit;
  INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES (p_account, NULL, 'platform.member_custom_role_cleared', p_user::text,
      jsonb_build_object('platform_admin_email', v_actor, 'platform_audit_id', v_audit, 'reason', v_reason, 'custom_role_id', v_custom, 'role', v_role));
  RETURN jsonb_build_object('changed', true, 'role', v_role);
END $$;
REVOKE ALL ON FUNCTION crm_platform_clear_custom_role(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_clear_custom_role(uuid, uuid, text, text) TO bodhinox_platform;

COMMIT;
