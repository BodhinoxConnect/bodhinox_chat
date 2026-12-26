-- ca3-d1: the numbers a workspace must not phone (AI calling, off by default). Calls only: consent for WhatsApp stays where it is.
--
-- Kept by number, not by contact: an unknown caller fits, and a merge has nothing to move. An entry counts while removed_at is empty.
--   phone_number has one spelling only, the first of callerSpellings() (src/lib/voice/caller-number.ts); any other is refused, as an entry
--   under it would never be found.
-- An admin reads, adds and removes. An agent adds from a call only. An entry with source 'complaint' is made and removed by our staff only.
-- erased_at: the contact was erased. The bare number goes on counting, without its call, and the workspace sees it no more.
-- The worker adds only what a caller asked for, by voice or key. It cannot delete an entry that still counts; that goes with its workspace only.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421100500_voice_dnc.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- The foreign keys lock accounts, then voice_calls, as a purge does.
CREATE TABLE voice_dnc_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  -- 910 and ten digits is an Indian number with a trunk 0: the other spelling of the same number.
  phone_number text NOT NULL CHECK (phone_number ~ '^[1-9][0-9]{6,14}$' AND phone_number !~ '^910[1-9][0-9]{9}$'),
  source text NOT NULL CHECK (source IN ('voice', 'key', 'staff', 'complaint')),
  call_id uuid,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  removed_by uuid,
  erased_at timestamptz,
  CONSTRAINT voice_dnc_entries_call_fkey FOREIGN KEY (account_id, call_id)
    REFERENCES voice_calls (account_id, id) ON DELETE SET NULL (call_id),
  CONSTRAINT voice_dnc_entries_created_check CHECK (created_by IS NULL OR source = 'staff'),
  CONSTRAINT voice_dnc_entries_removed_check CHECK (removed_by IS NULL OR removed_at IS NOT NULL)
);
CREATE UNIQUE INDEX voice_dnc_entries_number_key ON voice_dnc_entries (account_id, phone_number) WHERE removed_at IS NULL;
CREATE INDEX voice_dnc_entries_removed_idx ON voice_dnc_entries (account_id, removed_at);
CREATE INDEX voice_dnc_entries_call_idx ON voice_dnc_entries (account_id, call_id) WHERE call_id IS NOT NULL;
ALTER TABLE voice_dnc_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_dnc_entries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_dnc_entries FROM PUBLIC;
CREATE POLICY admin_read ON voice_dnc_entries FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin') AND erased_at IS NULL);
CREATE POLICY staff_insert ON voice_dnc_entries FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND source = 'staff' AND created_by = app_user_id()
    AND (app_write_allowed('admin') OR (app_write_allowed('agent') AND call_id IS NOT NULL)));
CREATE POLICY admin_remove ON voice_dnc_entries FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin') AND source <> 'complaint' AND removed_at IS NULL AND erased_at IS NULL)
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND removed_at IS NOT NULL AND removed_by = app_user_id());
CREATE POLICY worker_rows ON voice_dnc_entries FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY worker_insert_heard ON voice_dnc_entries AS RESTRICTIVE FOR INSERT TO bodhinox_worker
  WITH CHECK (account_id = app_account_id() AND source IN ('voice', 'key'));
CREATE POLICY worker_delete_removed ON voice_dnc_entries AS RESTRICTIVE FOR DELETE TO bodhinox_worker
  USING (account_id = app_account_id() AND removed_at IS NOT NULL);
GRANT SELECT, INSERT (phone_number, source, call_id, created_by), UPDATE (removed_at, removed_by) ON voice_dnc_entries TO bodhinox_app;
GRANT SELECT, INSERT (phone_number, source, call_id), UPDATE (erased_at), DELETE ON voice_dnc_entries TO bodhinox_worker;

-- For every role, the owner of a function too. The call may only go away (its foreign key does that), a removed entry never counts again and
-- an erased one is never shown again. Both times are the database's.
CREATE FUNCTION voice_dnc_entries_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF (NEW.id, NEW.account_id, NEW.phone_number, NEW.source, NEW.created_by, NEW.created_at)
      IS DISTINCT FROM (OLD.id, OLD.account_id, OLD.phone_number, OLD.source, OLD.created_by, OLD.created_at)
    OR (NEW.call_id IS NOT NULL AND NEW.call_id IS DISTINCT FROM OLD.call_id)
    OR (OLD.removed_at IS NOT NULL AND (NEW.removed_at, NEW.removed_by) IS DISTINCT FROM (OLD.removed_at, OLD.removed_by))
    OR (OLD.erased_at IS NOT NULL AND NEW.erased_at IS NULL) THEN
    RAISE EXCEPTION 'voice_dnc_entry_fixed' USING ERRCODE = '22023';
  END IF;
  IF OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL THEN NEW.removed_at := now(); END IF;
  IF NEW.erased_at IS NOT NULL THEN
    NEW.erased_at := COALESCE(OLD.erased_at, now());
    NEW.call_id := NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION voice_dnc_entries_guard() FROM PUBLIC;
CREATE TRIGGER voice_dnc_entries_guard BEFORE UPDATE ON voice_dnc_entries
  FOR EACH ROW EXECUTE FUNCTION voice_dnc_entries_guard();

-- FORCE RLS binds the owner of the console's functions too: without these policies they would silently see and change nothing. Skipped when
-- the owner bypasses RLS anyway.
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY voice_rules_owner_read ON voice_dnc_entries FOR SELECT TO %I USING (true)', current_user);
    EXECUTE format('CREATE POLICY voice_rules_owner_insert ON voice_dnc_entries FOR INSERT TO %I WITH CHECK (true)', current_user);
    EXECUTE format('CREATE POLICY voice_rules_owner_update ON voice_dnc_entries FOR UPDATE TO %I USING (true) WITH CHECK (true)', current_user);
  END IF;
END $$;
COMMIT;
