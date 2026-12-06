-- Per-channel team access, hardening: pin the search_path of the access function and the
-- assignee trigger function so no schema on a caller's path can shadow the tables they read.
-- Same bodies as 20261220000000_member_channel_access; CREATE OR REPLACE keeps the grants.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION member_channel_allows(p_account uuid, p_user uuid, p_role text, p_channel text,
  p_whatsapp_config uuid, p_instagram_account uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT COALESCE(p_role, 'owner') NOT IN ('agent','viewer')
    OR NOT EXISTS (SELECT 1 FROM member_channel_scopes s WHERE s.account_id=p_account AND s.user_id=p_user)
    OR EXISTS (SELECT 1 FROM member_channel_grants g WHERE g.account_id=p_account AND g.user_id=p_user
      AND CASE WHEN p_channel='instagram' THEN g.instagram_account_id=p_instagram_account
               ELSE g.whatsapp_config_id=p_whatsapp_config END)
$$;

CREATE OR REPLACE FUNCTION conversations_assignee_channel_access() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.assigned_agent_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND NEW.assigned_agent_id IS NOT DISTINCT FROM OLD.assigned_agent_id THEN RETURN NEW; END IF;
  IF NOT member_channel_allows(NEW.account_id, NEW.assigned_agent_id,
      (SELECT m.role FROM account_memberships m WHERE m.account_id=NEW.account_id AND m.user_id=NEW.assigned_agent_id),
      NEW.channel, NEW.whatsapp_config_id, NEW.instagram_account_id) THEN
    RAISE EXCEPTION 'assignee cannot access this conversation''s channel'
      USING ERRCODE='42501', HINT='member_channel_access';
  END IF;
  RETURN NEW;
END $$;
