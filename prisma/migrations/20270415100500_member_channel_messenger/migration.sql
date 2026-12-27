-- v2.3-f: per-member access to Messenger chats, per Facebook Page. A limited member (member_channel_scopes row) sees no Messenger
-- chat until a Page is ticked: the existing rows name no Page. Unlimited members, owners and admins see every Page.
--
-- member_channel_allows gets a second form with the chat's Page. It is the body of 20270410100400_custom_role_functions (a custom
-- role without chats has no channel) with one more case. The 6-argument form stays for the release that still serves while this
-- runs and for calls about a WhatsApp number; asked about a 'messenger' chat it compares the empty number and refuses.
-- The assignment trigger's function asks the new form; the trigger itself does not change, so conversations is not locked.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270415100500_member_channel_messenger.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE member_channel_grants ADD COLUMN messenger_page_id uuid;
ALTER TABLE member_channel_grants ADD CONSTRAINT member_channel_grants_messenger_page_id_fkey
  FOREIGN KEY (account_id, messenger_page_id) REFERENCES messenger_pages(account_id, id) ON DELETE CASCADE NOT VALID;
ALTER TABLE member_channel_grants DROP CONSTRAINT member_channel_grants_one_channel; -- additive-exception: re-added below in the same transaction as a superset (counts the Page too)
ALTER TABLE member_channel_grants ADD CONSTRAINT member_channel_grants_one_channel
  CHECK (num_nonnulls(whatsapp_config_id, instagram_account_id, messenger_page_id) = 1) NOT VALID;

CREATE FUNCTION member_channel_allows(p_account uuid, p_user uuid, p_role text, p_channel text,
  p_whatsapp_config uuid, p_instagram_account uuid, p_messenger_page uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT NOT EXISTS (SELECT 1 FROM account_memberships m JOIN account_roles cr ON cr.account_id=m.account_id AND cr.id=m.custom_role_id
      WHERE m.account_id=p_account AND m.user_id=p_user AND cr.access->>'chats'='none')
    AND (COALESCE(p_role, 'owner') NOT IN ('agent','viewer')
    OR NOT EXISTS (SELECT 1 FROM member_channel_scopes s WHERE s.account_id=p_account AND s.user_id=p_user)
    OR CASE WHEN p_channel='webchat'
      THEN EXISTS (SELECT 1 FROM member_channel_scopes s WHERE s.account_id=p_account AND s.user_id=p_user AND s.webchat)
      ELSE EXISTS (SELECT 1 FROM member_channel_grants g WHERE g.account_id=p_account AND g.user_id=p_user
        AND CASE WHEN p_channel='instagram' THEN g.instagram_account_id=p_instagram_account
                 WHEN p_channel='messenger' THEN g.messenger_page_id=p_messenger_page
                 ELSE g.whatsapp_config_id=p_whatsapp_config END)
    END)
$$;
REVOKE ALL ON FUNCTION member_channel_allows(uuid,uuid,text,text,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION member_channel_allows(uuid,uuid,text,text,uuid,uuid,uuid) TO bodhinox_app,bodhinox_worker;

CREATE OR REPLACE FUNCTION conversations_assignee_channel_access() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.assigned_agent_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND NEW.assigned_agent_id IS NOT DISTINCT FROM OLD.assigned_agent_id THEN RETURN NEW; END IF;
  IF NOT member_channel_allows(NEW.account_id, NEW.assigned_agent_id,
      (SELECT m.role FROM account_memberships m WHERE m.account_id=NEW.account_id AND m.user_id=NEW.assigned_agent_id),
      NEW.channel, NEW.whatsapp_config_id, NEW.instagram_account_id, NEW.messenger_page_id) THEN
    RAISE EXCEPTION 'assignee cannot access this conversation''s channel'
      USING ERRCODE='42501', HINT='member_channel_access';
  END IF;
  RETURN NEW;
END $$;

COMMIT;
