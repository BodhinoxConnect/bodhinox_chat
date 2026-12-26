-- A01 (mark unread for me, mute a chat; switch INBOX_CHAT_TOOLS_ENABLED, off by default): what one member set on one chat.
-- Personal, like conversation_pins: each member reads and writes only their own rows (user_id = app_user_id()). The worker
-- reads muted_at when it creates new-message alerts (src/lib/inbox/notify.ts) and changes nothing. A row goes with its chat,
-- its member's membership (keys added in the next files) and its workspace. Additive: one new table.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE conversation_member_state (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  muted_at timestamptz,
  unread_marked_at timestamptz,
  PRIMARY KEY (account_id, user_id, conversation_id)
);
-- Alerts, a contact merge and deleting a chat look a chat's rows up.
CREATE INDEX conversation_member_state_conversation_idx ON conversation_member_state (account_id, conversation_id);

ALTER TABLE conversation_member_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_member_state FORCE ROW LEVEL SECURITY;
CREATE POLICY own_read ON conversation_member_state FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id());
CREATE POLICY own_write ON conversation_member_state FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id())
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id());
CREATE POLICY worker_read ON conversation_member_state FOR SELECT TO bodhinox_worker
  USING (account_id = app_account_id());
GRANT SELECT, INSERT ON conversation_member_state TO bodhinox_app;
GRANT UPDATE (muted_at, unread_marked_at) ON conversation_member_state TO bodhinox_app;
GRANT SELECT ON conversation_member_state TO bodhinox_worker;

-- A contact merge (crm_merge_contacts) moves every row that points at the folded conversation onto the kept one. A member
-- with a row on both keeps one row with what they set on either; the moving row is skipped and leaves with the folded
-- conversation (FK cascade).
CREATE FUNCTION conversation_member_state_merge_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  UPDATE conversation_member_state SET muted_at = COALESCE(muted_at, NEW.muted_at),
      unread_marked_at = COALESCE(unread_marked_at, NEW.unread_marked_at)
    WHERE account_id = NEW.account_id AND user_id = NEW.user_id AND conversation_id = NEW.conversation_id;
  IF FOUND THEN RETURN NULL; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION conversation_member_state_merge_guard() FROM PUBLIC;
CREATE TRIGGER conversation_member_state_merge_guard BEFORE UPDATE OF conversation_id ON conversation_member_state
  FOR EACH ROW WHEN (NEW.conversation_id IS DISTINCT FROM OLD.conversation_id)
  EXECUTE FUNCTION conversation_member_state_merge_guard();

COMMIT;
