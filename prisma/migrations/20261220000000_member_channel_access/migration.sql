-- Per-channel team access: an admin can limit an agent or viewer to some of the
-- workspace's WhatsApp numbers and Instagram accounts ("Limits which chats this
-- member can see and answer"). Enforced in application queries through
-- conversationVisibleSql (src/lib/inbox/inbox-scope.ts); tenancy stays in RLS.
--
--   member_channel_scopes   one row = this member is limited to their grants.
--                           No row = every channel (today's behaviour, the default).
--   member_channel_grants   one row per allowed number or Instagram account.
--
-- A grant cascades away with its number or account row, and both cascade away with
-- the membership, so a member limited to a channel that no longer exists keeps the
-- scope row and sees no channels (never every channel). Owners and admins are never
-- limited: the predicates ignore their rows. Every member reads the rows (the
-- visibility predicate runs as the caller); only admins and owners write them.
--
-- Assignment backstop: a trigger refuses assigning a conversation to an agent or
-- viewer who cannot access its channel (routing and the inbox skip them first).
--
-- Additive only.
SET LOCAL lock_timeout = '5s';

CREATE TABLE member_channel_scopes (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid,
  user_id uuid NOT NULL,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, user_id),
  FOREIGN KEY (account_id, user_id) REFERENCES account_memberships(account_id, user_id) ON DELETE CASCADE
);
ALTER TABLE member_channel_scopes ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_channel_scopes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON member_channel_scopes FOR SELECT TO bodhinox_app,bodhinox_worker
  USING (account_id=app_account_id());
CREATE POLICY tenant_write ON member_channel_scopes FOR ALL TO bodhinox_app
  USING (account_id=app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id=app_account_id() AND app_write_allowed('admin'));
GRANT SELECT,INSERT,DELETE ON member_channel_scopes TO bodhinox_app;
GRANT UPDATE (updated_by, updated_at) ON member_channel_scopes TO bodhinox_app;
GRANT SELECT ON member_channel_scopes TO bodhinox_worker;

CREATE TABLE member_channel_grants (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid,
  user_id uuid NOT NULL,
  whatsapp_config_id uuid,
  instagram_account_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT member_channel_grants_one_channel CHECK (num_nonnulls(whatsapp_config_id, instagram_account_id) = 1),
  FOREIGN KEY (account_id, user_id) REFERENCES member_channel_scopes(account_id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, whatsapp_config_id) REFERENCES whatsapp_config(account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, instagram_account_id) REFERENCES instagram_accounts(account_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX member_channel_grants_number_key ON member_channel_grants (account_id, user_id, whatsapp_config_id)
  WHERE whatsapp_config_id IS NOT NULL;
CREATE UNIQUE INDEX member_channel_grants_instagram_key ON member_channel_grants (account_id, user_id, instagram_account_id)
  WHERE instagram_account_id IS NOT NULL;
CREATE INDEX member_channel_grants_number_idx ON member_channel_grants (account_id, whatsapp_config_id)
  WHERE whatsapp_config_id IS NOT NULL;
CREATE INDEX member_channel_grants_instagram_idx ON member_channel_grants (account_id, instagram_account_id)
  WHERE instagram_account_id IS NOT NULL;
ALTER TABLE member_channel_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_channel_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON member_channel_grants FOR SELECT TO bodhinox_app,bodhinox_worker
  USING (account_id=app_account_id());
CREATE POLICY tenant_write ON member_channel_grants FOR ALL TO bodhinox_app
  USING (account_id=app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id=app_account_id() AND app_write_allowed('admin'));
GRANT SELECT,INSERT,DELETE ON member_channel_grants TO bodhinox_app;
GRANT SELECT ON member_channel_grants TO bodhinox_worker;

-- May this member (with this role) work on a conversation of this channel? The same
-- rule as memberChannelAllowsSql in src/lib/inbox/inbox-scope.ts. SECURITY INVOKER:
-- it reads the two tables above under the caller's RLS.
CREATE FUNCTION member_channel_allows(p_account uuid, p_user uuid, p_role text, p_channel text,
  p_whatsapp_config uuid, p_instagram_account uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT COALESCE(p_role, 'owner') NOT IN ('agent','viewer')
    OR NOT EXISTS (SELECT 1 FROM member_channel_scopes s WHERE s.account_id=p_account AND s.user_id=p_user)
    OR EXISTS (SELECT 1 FROM member_channel_grants g WHERE g.account_id=p_account AND g.user_id=p_user
      AND CASE WHEN p_channel='instagram' THEN g.instagram_account_id=p_instagram_account
               ELSE g.whatsapp_config_id=p_whatsapp_config END)
$$;
REVOKE ALL ON FUNCTION member_channel_allows(uuid,uuid,text,text,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION member_channel_allows(uuid,uuid,text,text,uuid,uuid) TO bodhinox_app,bodhinox_worker;

-- A removed member (no membership row) is left to the assignee membership key. The
-- trigger is named to run after conversations_default_number, which fills the number.
CREATE FUNCTION conversations_assignee_channel_access() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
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
CREATE TRIGGER conversations_zz_assignee_channel_access BEFORE INSERT OR UPDATE OF assigned_agent_id ON conversations
  FOR EACH ROW EXECUTE FUNCTION conversations_assignee_channel_access(); -- additive-exception: CREATE TRIGGER takes a brief SHARE ROW EXCLUSIVE lock on conversations, no rewrite
