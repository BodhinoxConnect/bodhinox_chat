-- A01 (star a message, switch INBOX_CHAT_TOOLS_ENABLED, off by default): messages a member starred. Personal, like
-- conversation_pins: each member reads and writes only their own rows (user_id = app_user_id()). The chat is not stored:
-- it is read from the message, so a contact merge, which moves the messages, needs nothing here. A star goes with its
-- message, its member's membership (keys added in the next files) and its workspace. starred_at keeps milliseconds, so the
-- list's page cursor is exact. Additive: one new table.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE message_stars (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  message_id uuid NOT NULL,
  starred_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, user_id, message_id)
);
-- The member's list, newest star first.
CREATE INDEX message_stars_list_idx ON message_stars (account_id, user_id, starred_at DESC, message_id DESC);
-- Deleting a message looks its stars up.
CREATE INDEX message_stars_message_idx ON message_stars (account_id, message_id);

ALTER TABLE message_stars ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_stars FORCE ROW LEVEL SECURITY;
CREATE POLICY own_read ON message_stars FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id());
CREATE POLICY own_write ON message_stars FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id())
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id());
GRANT SELECT, INSERT, DELETE ON message_stars TO bodhinox_app;

COMMIT;
