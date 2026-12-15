-- V1.2 website chat in the team inbox (v1.2-w3): per-member access to web chats.
--
-- A limited member (member_channel_scopes row, role agent or viewer) sees web chats only when
-- the new scope column `webchat` is true: all of the workspace's widgets together, never per
-- widget. Unlimited members, owners and admins always see them. The default false keeps every
-- existing limited member exactly as limited as before (they never saw a web chat: none exist
-- while WEBCHAT_ENABLED has never been on).
--
-- member_channel_allows gives the same answer as before for whatsapp and instagram rows; only a
-- 'webchat' channel reads the new column. Metadata-only ADD COLUMN (constant default), no rewrite.
SET LOCAL lock_timeout = '5s';

ALTER TABLE member_channel_scopes ADD COLUMN webchat boolean NOT NULL DEFAULT false;

-- INSERT is already granted table-wide; UPDATE is per column.
GRANT UPDATE (webchat) ON member_channel_scopes TO bodhinox_app;

CREATE OR REPLACE FUNCTION member_channel_allows(p_account uuid, p_user uuid, p_role text, p_channel text,
  p_whatsapp_config uuid, p_instagram_account uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT COALESCE(p_role, 'owner') NOT IN ('agent','viewer')
    OR NOT EXISTS (SELECT 1 FROM member_channel_scopes s WHERE s.account_id=p_account AND s.user_id=p_user)
    OR CASE WHEN p_channel='webchat'
      THEN EXISTS (SELECT 1 FROM member_channel_scopes s WHERE s.account_id=p_account AND s.user_id=p_user AND s.webchat)
      ELSE EXISTS (SELECT 1 FROM member_channel_grants g WHERE g.account_id=p_account AND g.user_id=p_user
        AND CASE WHEN p_channel='instagram' THEN g.instagram_account_id=p_instagram_account
                 ELSE g.whatsapp_config_id=p_whatsapp_config END)
    END
$$;
