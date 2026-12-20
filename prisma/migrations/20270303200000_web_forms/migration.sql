-- v2.4-f: web forms base, saved half-filled answers and one finish reminder (WEB_FORMS_ENABLED, default off).
-- web_forms: a form an admin builds (the WhatsApp forms FormDefinition JSON), served at /f/<public_key> while 'live'.
-- web_form_drafts: one row per visitor attempt; a finished row is the submission. An anonymous draft is found by
-- sha256(token) only; a draft opened from a signed personal link (sent by a flow inside a conversation) carries the
-- contact and that conversation, and only such a draft may get the one reminder. Anonymous answers never touch contacts.
-- Tenancy: composite foreign keys keep form, contact and conversation inside the row's own workspace; forced
-- row-level security. Forms: members read, admins write, the worker reads. Drafts: members read (not the token hash),
-- only the worker writes (the public routes run as the worker role under withTenant).
-- Additive: new tables and one SECURITY DEFINER lookup.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE web_forms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  public_key text NOT NULL UNIQUE CHECK (public_key ~ '^[a-z0-9]{12}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object' AND octet_length(definition::text) <= 131072),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','live','closed')),
  reminder_enabled boolean NOT NULL DEFAULT false,
  reminder_after_minutes integer NOT NULL DEFAULT 60 CHECK (reminder_after_minutes BETWEEN 15 AND 1440),
  reminder_text text CHECK (reminder_text IS NULL OR char_length(reminder_text) BETWEEN 1 AND 500),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT web_forms_reminder_needs_text_check CHECK (NOT reminder_enabled OR reminder_text IS NOT NULL),
  UNIQUE (account_id, id)
);
CREATE INDEX web_forms_account_created_idx ON web_forms(account_id, created_at);

ALTER TABLE web_forms ENABLE ROW LEVEL SECURITY;
ALTER TABLE web_forms FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON web_forms FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON web_forms FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE, DELETE ON web_forms TO bodhinox_app;
GRANT SELECT ON web_forms TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON web_forms
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE web_form_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  form_id uuid NOT NULL,
  contact_id uuid,
  -- The conversation the personal link was sent in; the reminder goes there only.
  conversation_id uuid,
  token_hash text UNIQUE CHECK (token_hash IS NULL OR token_hash ~ '^[0-9a-f]{64}$'),
  answers jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(answers) = 'object' AND octet_length(answers::text) <= 65536),
  step smallint NOT NULL DEFAULT 0 CHECK (step BETWEEN 0 AND 10),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','finished')),
  finished_at timestamptz,
  expires_at timestamptz NOT NULL,
  reminder_status text CHECK (reminder_status IS NULL OR reminder_status IN ('queued','sending','sent','skipped','failed','outcome_unknown')),
  reminder_reason text CHECK (reminder_reason IS NULL OR char_length(reminder_reason) <= 40),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT web_form_drafts_form_fkey FOREIGN KEY (account_id, form_id)
    REFERENCES web_forms(account_id, id) ON DELETE CASCADE,
  -- Erasing a contact erases their answers.
  CONSTRAINT web_form_drafts_contact_fkey FOREIGN KEY (account_id, contact_id)
    REFERENCES contacts(account_id, id) ON DELETE CASCADE,
  CONSTRAINT web_form_drafts_conversation_fkey FOREIGN KEY (account_id, conversation_id)
    REFERENCES conversations(account_id, id) ON DELETE SET NULL (conversation_id),
  CONSTRAINT web_form_drafts_owner_check CHECK (contact_id IS NOT NULL OR token_hash IS NOT NULL),
  CONSTRAINT web_form_drafts_conversation_check CHECK (conversation_id IS NULL OR contact_id IS NOT NULL),
  UNIQUE (account_id, id)
);
-- One open draft per contact per form.
CREATE UNIQUE INDEX web_form_drafts_open_contact_key ON web_form_drafts(account_id, form_id, contact_id)
  WHERE status = 'open' AND contact_id IS NOT NULL;
CREATE INDEX web_form_drafts_form_created_idx ON web_form_drafts(account_id, form_id, created_at);
CREATE INDEX web_form_drafts_open_expiry_idx ON web_form_drafts(account_id, expires_at) WHERE status = 'open';

ALTER TABLE web_form_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE web_form_drafts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON web_form_drafts FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON web_form_drafts FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id())
  WITH CHECK (account_id = app_account_id());
-- Members read every column but the token hash; the app role never writes drafts.
GRANT SELECT (id, account_id, form_id, contact_id, conversation_id, answers, step, status, finished_at, expires_at,
  reminder_status, reminder_reason, created_at, updated_at) ON web_form_drafts TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON web_form_drafts TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON web_form_drafts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- The only cross-tenant lookup the public form page needs: a live form by its key.
CREATE FUNCTION resolve_web_form(p_key text)
RETURNS TABLE(account_id uuid, form_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT f.account_id, f.id FROM web_forms f WHERE f.public_key = p_key AND f.status = 'live'
$$;
REVOKE ALL ON FUNCTION resolve_web_form(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_web_form(text) TO bodhinox_worker;

-- FORCE RLS applies to the definer's owner too (pattern 20261106100500_appointments_wiring).
DO $$ BEGIN
  EXECUTE format('CREATE POLICY web_forms_migration_owner ON web_forms FOR SELECT TO %I USING (true)', current_user);
END $$;

COMMIT;
