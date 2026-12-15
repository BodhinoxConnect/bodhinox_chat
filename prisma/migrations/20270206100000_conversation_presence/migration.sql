SET LOCAL lock_timeout = '5s';

-- v1.1-f (switch INBOX_COLLISION_ENABLED): teammate collision in the inbox. One row per member per
-- chat holding their last beat (last_seen_at) and last typing ping (typing_at). Every member of the
-- workspace may read the rows (who else is here); each member writes only their own row
-- (user_id = app_user_id()). The worker sweeps rows older than 10 minutes (data-retention.ts).
-- Deliberately no domain_outbox trigger: presence is polled, never pushed. Additive: one new table.
CREATE TABLE conversation_presence (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  typing_at timestamptz,
  PRIMARY KEY (account_id, conversation_id, user_id),
  FOREIGN KEY (account_id, conversation_id) REFERENCES conversations(account_id, id) ON DELETE CASCADE
);
CREATE INDEX conversation_presence_seen_idx ON conversation_presence (account_id, last_seen_at);

ALTER TABLE conversation_presence ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_presence FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON conversation_presence FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY own_write ON conversation_presence FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id())
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id());
CREATE POLICY worker_sweep ON conversation_presence FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id())
  WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT, DELETE ON conversation_presence TO bodhinox_app;
GRANT UPDATE (last_seen_at, typing_at) ON conversation_presence TO bodhinox_app;
GRANT SELECT, DELETE ON conversation_presence TO bodhinox_worker;

-- A contact merge (crm_merge_contacts) moves every row that points at the folded conversation onto
-- the kept one. Presence rows are short-lived: a moving row is simply skipped and leaves with the
-- folded conversation (FK cascade).
CREATE FUNCTION conversation_presence_merge_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION conversation_presence_merge_guard() FROM PUBLIC;
CREATE TRIGGER conversation_presence_merge_guard BEFORE UPDATE OF conversation_id ON conversation_presence
  FOR EACH ROW WHEN (NEW.conversation_id IS DISTINCT FROM OLD.conversation_id)
  EXECUTE FUNCTION conversation_presence_merge_guard();
