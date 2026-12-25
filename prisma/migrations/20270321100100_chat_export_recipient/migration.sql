-- v3.0-f: the one address a chat export link may be emailed to: the member's own sign-in address, and only while it is
-- verified, the user is not disabled or deleted, and they are still a member of the current workspace. Function only.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION crm_chat_export_recipient(p_user uuid) RETURNS TABLE(email text, role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT u.email, m.role::text FROM account_memberships m JOIN auth_users u ON u.id = m.user_id
  WHERE m.account_id = app_account_id() AND m.user_id = p_user
    AND u.email_verified_at IS NOT NULL AND u.disabled_at IS NULL AND u.deleted_at IS NULL
$$;
REVOKE ALL ON FUNCTION crm_chat_export_recipient(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_chat_export_recipient(uuid) TO bodhinox_worker;

COMMIT;
