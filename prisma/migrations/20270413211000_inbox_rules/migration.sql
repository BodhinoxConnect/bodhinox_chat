-- A04 (238, 206, switch INBOX_RULES_ENABLED, off by default): rules an admin writes for incoming WhatsApp and Instagram
-- messages. The conditions are those of routing_rules (src/lib/inbox/routing.ts reads both). result 'label' adds label_id;
-- 'ignore' keeps the sender's chat closed and archived (src/lib/inbox/inbox-rules.ts). At most 30 for each workspace, counted
-- under a per-workspace lock. Conditions can hold a phone number, so only admins read them. The worker only reads.
-- The key to the label is in 20270413211100. A new table: no existing row is touched.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413211000_inbox_rules, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE inbox_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) >= 1 AND char_length(name) <= 120),
  position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  enabled boolean NOT NULL DEFAULT false,
  conditions jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(conditions) = 'object'),
  result text NOT NULL CHECK (result IN ('label', 'ignore')),
  label_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  CONSTRAINT inbox_rules_label_check CHECK ((result = 'label') = (label_id IS NOT NULL))
);
CREATE INDEX inbox_rules_label_idx ON inbox_rules (account_id, label_id);

ALTER TABLE inbox_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE inbox_rules FORCE ROW LEVEL SECURITY;
REVOKE ALL ON inbox_rules FROM PUBLIC;
CREATE POLICY admin_read ON inbox_rules FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_insert ON inbox_rules FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_update ON inbox_rules FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_delete ON inbox_rules FOR DELETE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT ON inbox_rules TO bodhinox_app, bodhinox_worker;
GRANT INSERT (account_id, name, position, conditions, result, label_id) ON inbox_rules TO bodhinox_app;
GRANT UPDATE (name, position, enabled, conditions, result, label_id, updated_at) ON inbox_rules TO bodhinox_app;
GRANT DELETE ON inbox_rules TO bodhinox_app;

CREATE FUNCTION inbox_rules_cap() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('inbox_rules:' || NEW.account_id::text, 0));
  IF (SELECT count(*) FROM inbox_rules WHERE account_id = NEW.account_id) >= 30 THEN
    RAISE EXCEPTION 'inbox_rules_limit' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION inbox_rules_cap() FROM PUBLIC;
CREATE TRIGGER inbox_rules_cap BEFORE INSERT ON inbox_rules
  FOR EACH ROW EXECUTE FUNCTION inbox_rules_cap();
COMMIT;
