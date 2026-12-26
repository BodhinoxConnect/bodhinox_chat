-- ca3-d1: complaints about AI calls, and who accepted the calling terms (AI calling, off by default).
--
-- voice_complaints: codes only, no words and no phone number: the number stands in voice_dnc_entries alone. An admin adds one and closes it
--   once; one that our staff wrote down (by_staff) is theirs to close. The worker has no rights here.
-- voice_terms_acceptances: one row per workspace and version of the terms, written by an owner in their own name. Never changed.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421100600_voice_complaints_terms.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- The foreign keys lock accounts, then voice_calls, as a purge does.
CREATE TABLE voice_complaints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('unwanted_call', 'ai_not_said', 'wrong_information', 'privacy', 'other')),
  source text NOT NULL CHECK (source IN ('caller', 'operator', 'authority', 'other')),
  by_staff boolean NOT NULL DEFAULT false,
  call_id uuid,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  result text CHECK (result IN ('solved', 'not_ours', 'not_true')),
  UNIQUE (account_id, id),
  CONSTRAINT voice_complaints_call_fkey FOREIGN KEY (account_id, call_id)
    REFERENCES voice_calls (account_id, id) ON DELETE SET NULL (call_id),
  CONSTRAINT voice_complaints_created_check CHECK (created_by IS NULL OR NOT by_staff),
  CONSTRAINT voice_complaints_closed_check CHECK ((closed_at IS NULL) = (result IS NULL))
);
ALTER TABLE voice_complaints ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_complaints FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_complaints FROM PUBLIC;
CREATE POLICY admin_read ON voice_complaints FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_insert ON voice_complaints FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND NOT by_staff AND created_by = app_user_id());
CREATE POLICY admin_close ON voice_complaints FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin') AND NOT by_staff AND closed_at IS NULL)
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND closed_at IS NOT NULL);
GRANT SELECT, INSERT (kind, source, call_id, created_by), UPDATE (closed_at, result) ON voice_complaints TO bodhinox_app;

-- For every role, the owner of a function too. The call may only go away (its foreign key does that), and a closed one stays as it is.
CREATE FUNCTION voice_complaints_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF (NEW.id, NEW.account_id, NEW.kind, NEW.source, NEW.by_staff, NEW.created_by, NEW.created_at)
      IS DISTINCT FROM (OLD.id, OLD.account_id, OLD.kind, OLD.source, OLD.by_staff, OLD.created_by, OLD.created_at)
    OR (NEW.call_id IS NOT NULL AND NEW.call_id IS DISTINCT FROM OLD.call_id)
    OR (OLD.closed_at IS NOT NULL AND (NEW.closed_at, NEW.result) IS DISTINCT FROM (OLD.closed_at, OLD.result)) THEN
    RAISE EXCEPTION 'voice_complaint_fixed' USING ERRCODE = '22023';
  END IF;
  IF OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL THEN NEW.closed_at := now(); END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION voice_complaints_guard() FROM PUBLIC;
CREATE TRIGGER voice_complaints_guard BEFORE UPDATE ON voice_complaints
  FOR EACH ROW EXECUTE FUNCTION voice_complaints_guard();

CREATE TABLE voice_terms_acceptances (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  version text NOT NULL CHECK (version ~ '^[A-Za-z0-9._-]{1,40}$'),
  accepted_by uuid NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, version)
);
ALTER TABLE voice_terms_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_terms_acceptances FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_terms_acceptances FROM PUBLIC;
CREATE POLICY admin_read ON voice_terms_acceptances FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY owner_insert ON voice_terms_acceptances FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('owner') AND accepted_by = app_user_id());
CREATE POLICY worker_read ON voice_terms_acceptances FOR SELECT TO bodhinox_worker
  USING (account_id = app_account_id());
GRANT SELECT, INSERT (version, accepted_by) ON voice_terms_acceptances TO bodhinox_app;
GRANT SELECT ON voice_terms_acceptances TO bodhinox_worker;

-- For the console's functions, as in 20270421100500.
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY voice_rules_owner_read ON voice_complaints FOR SELECT TO %I USING (true)', current_user);
    EXECUTE format('CREATE POLICY voice_rules_owner_insert ON voice_complaints FOR INSERT TO %I WITH CHECK (true)', current_user);
    EXECUTE format('CREATE POLICY voice_rules_owner_update ON voice_complaints FOR UPDATE TO %I USING (true) WITH CHECK (true)', current_user);
  END IF;
END $$;
COMMIT;
