-- A04 (229, switch INBOX_CLOSE_TOOLS_ENABLED, off by default): the reasons a workspace offers when a member closes a chat.
-- At most 20 active ones (a guard trigger counts under a per-workspace lock, which the compulsory setting takes too,
-- src/lib/inbox/close-reasons.ts) and 200 with the archived ones. A reason is archived, never deleted, so a closed chat keeps
-- its reason: no role has DELETE. Members read, admins write, the worker only reads. A new table: no existing row is touched.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413210000_conversation_close_reasons, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE conversation_close_reasons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) >= 1 AND char_length(name) <= 40),
  position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id)
);
CREATE UNIQUE INDEX conversation_close_reasons_name_key ON conversation_close_reasons (account_id, lower(name));

ALTER TABLE conversation_close_reasons ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_close_reasons FORCE ROW LEVEL SECURITY;
REVOKE ALL ON conversation_close_reasons FROM PUBLIC;
CREATE POLICY tenant_read ON conversation_close_reasons FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY admin_insert ON conversation_close_reasons FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_update ON conversation_close_reasons FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT ON conversation_close_reasons TO bodhinox_app, bodhinox_worker;
GRANT INSERT (account_id, name, position) ON conversation_close_reasons TO bodhinox_app;
GRANT UPDATE (name, position, archived_at) ON conversation_close_reasons TO bodhinox_app;

CREATE FUNCTION conversation_close_reasons_cap() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.archived_at IS NOT NULL OR (TG_OP = 'UPDATE' AND OLD.archived_at IS NULL) THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('conversation_close_reasons:' || NEW.account_id::text, 0));
  IF (SELECT count(*) FROM conversation_close_reasons WHERE account_id = NEW.account_id AND archived_at IS NULL) >= 20
    OR (TG_OP = 'INSERT' AND (SELECT count(*) FROM conversation_close_reasons WHERE account_id = NEW.account_id) >= 200) THEN
    RAISE EXCEPTION 'conversation_close_reasons_limit' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION conversation_close_reasons_cap() FROM PUBLIC;
CREATE TRIGGER conversation_close_reasons_cap BEFORE INSERT OR UPDATE OF archived_at ON conversation_close_reasons
  FOR EACH ROW EXECUTE FUNCTION conversation_close_reasons_cap();
COMMIT;
