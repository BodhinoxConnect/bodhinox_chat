SET LOCAL lock_timeout = '5s';

-- Inbox P1.2 (owner decision D1): chats a member pinned to the top of their inbox.
-- Personal, like conversation_favourites: each member reads and writes only their own
-- rows (user_id = app_user_id()). At most 10 per member, counted by the server under a
-- per-member transaction lock (src/lib/inbox/pins.ts). A pin goes with its conversation,
-- its member's user and its workspace (FK cascades). Additive: one new table.
CREATE TABLE conversation_pins (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL,
  pinned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, user_id, conversation_id),
  FOREIGN KEY (account_id, conversation_id) REFERENCES conversations(account_id, id) ON DELETE CASCADE
);
CREATE INDEX conversation_pins_conversation_idx ON conversation_pins (account_id, conversation_id);

ALTER TABLE conversation_pins ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_pins FORCE ROW LEVEL SECURITY;
CREATE POLICY own_read ON conversation_pins FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id());
CREATE POLICY own_write ON conversation_pins FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id())
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id());
GRANT SELECT, INSERT, DELETE ON conversation_pins TO bodhinox_app;

-- A contact merge (crm_merge_contacts) moves every row that points at the folded
-- conversation onto the kept one. A member who pinned both keeps the kept pin: the
-- moving row is skipped and leaves with the folded conversation (FK cascade).
CREATE FUNCTION conversation_pins_merge_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM conversation_pins WHERE account_id = NEW.account_id AND user_id = NEW.user_id
      AND conversation_id = NEW.conversation_id) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION conversation_pins_merge_guard() FROM PUBLIC;
CREATE TRIGGER conversation_pins_merge_guard BEFORE UPDATE OF conversation_id ON conversation_pins
  FOR EACH ROW WHEN (NEW.conversation_id IS DISTINCT FROM OLD.conversation_id)
  EXECUTE FUNCTION conversation_pins_merge_guard();
