-- ca3-c: calls the AI is to make (AI calling, off by default). One row per wish to phone a contact, whatever number of attempts it takes.
--
-- Nobody may insert a row yet, and the app role has no right at all: without a row there is no dial. A later release gives those rights.
--   The worker moves a row through its states and removes it. It cannot change who is called, from which line or why.
-- phone_number is there only while a call runs or its result is unclear, in the one spelling of voice_dnc_entries, so two contacts with one
--   number count as one person: voice_call_requests_live_number_key allows one such row per number, whatever the channel.
-- call_id: the last call. A deleted call leaves a request that waits or has ended as it is; one that was calling becomes unclear (trigger).
-- A request that goes with its contact while a number is on it leaves that number on its call (trigger): the phone it was dialled on may still ring, and the
--   contact may have got another number since. An erasure removes the requests while their calls still have their contact, and then the calls: nothing stays.
-- crm_due_voice_dials(limit): the waiting requests whose time has come, of all workspaces, at most 100. Ids and times only. The oldest of each workspace first,
--   then the second of each, so that none takes all places. It reads the due rows only (voice_call_requests_due_idx).
-- The keys to contacts, voice_lines and voice_calls follow in 20270421101100 to 20270421101300, one parent per file.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421101000_voice_call_requests.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE voice_call_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL,
  line_id uuid NOT NULL,
  channel text NOT NULL DEFAULT 'pstn' CHECK (channel IN ('pstn', 'whatsapp')),
  purpose text NOT NULL CHECK (purpose IN ('service', 'transactional', 'promotional')),
  created_by uuid,
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'calling', 'unclear', 'done', 'cancelled')),
  code text CHECK (code ~ '^[a-z_]{1,40}$'),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 20),
  start_failures smallint NOT NULL DEFAULT 0 CHECK (start_failures BETWEEN 0 AND 20),
  next_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days',
  call_id uuid,
  phone_number text CHECK (phone_number ~ '^[1-9][0-9]{6,14}$' AND phone_number !~ '^910[1-9][0-9]{9}$'),
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  CONSTRAINT voice_call_requests_number_check CHECK ((phone_number IS NOT NULL) = (state IN ('calling', 'unclear'))),
  CONSTRAINT voice_call_requests_ended_check CHECK ((ended_at IS NOT NULL) = (state IN ('done', 'cancelled')))
);
CREATE UNIQUE INDEX voice_call_requests_live_number_key ON voice_call_requests (account_id, phone_number) WHERE state IN ('calling', 'unclear');
CREATE INDEX voice_call_requests_due_idx ON voice_call_requests (next_at) WHERE state = 'waiting';
CREATE INDEX voice_call_requests_contact_idx ON voice_call_requests (account_id, contact_id);
CREATE INDEX voice_call_requests_call_idx ON voice_call_requests (account_id, call_id) WHERE call_id IS NOT NULL;
ALTER TABLE voice_call_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_call_requests FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_call_requests FROM PUBLIC;
-- No policy for the app role and none for an insert: a grant on all tables, given by mistake, would still open nothing.
CREATE POLICY worker_read ON voice_call_requests FOR SELECT TO bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_update ON voice_call_requests FOR UPDATE TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY worker_delete ON voice_call_requests FOR DELETE TO bodhinox_worker
  USING (account_id = app_account_id());
GRANT SELECT, UPDATE (state, code, attempts, start_failures, next_at, call_id, phone_number, ended_at, updated_at), DELETE
  ON voice_call_requests TO bodhinox_worker;

-- For every role. An ended request never waits or calls again. None starts to call without a call of its own, new for each attempt: nothing
-- would ever end it, or an earlier attempt's call would stand for this one.
CREATE FUNCTION voice_call_requests_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF OLD.ended_at IS NOT NULL AND NEW.state <> OLD.state THEN
    RAISE EXCEPTION 'voice_call_request_ended' USING ERRCODE = '22023';
  END IF;
  IF NEW.state = 'calling' AND OLD.state <> 'calling' AND (NEW.call_id IS NULL OR NEW.call_id IS NOT DISTINCT FROM OLD.call_id) THEN
    RAISE EXCEPTION 'voice_call_request_no_call' USING ERRCODE = '22023';
  END IF;
  IF NEW.state = 'calling' AND NEW.call_id IS NULL THEN
    -- The foreign key took the call away. Nobody knows whether the phone rang, so the number stays taken.
    NEW.state := 'unclear';
    NEW.code := 'call_gone';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION voice_call_requests_guard() FROM PUBLIC;
CREATE TRIGGER voice_call_requests_guard BEFORE UPDATE ON voice_call_requests
  FOR EACH ROW EXECUTE FUNCTION voice_call_requests_guard();

-- As crm_voice_calls_keep_number(), which ran just before for the contact: its owner may write there under FORCE RLS (policy voice_call_unlink_owner).
CREATE FUNCTION voice_call_requests_keep_number() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  UPDATE voice_calls SET remote_phone = OLD.phone_number WHERE account_id = OLD.account_id AND id = OLD.call_id AND contact_id IS NULL;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION voice_call_requests_keep_number() FROM PUBLIC;
CREATE TRIGGER voice_call_requests_keep_number BEFORE DELETE ON voice_call_requests
  FOR EACH ROW WHEN (OLD.phone_number IS NOT NULL) EXECUTE FUNCTION voice_call_requests_keep_number();

-- FORCE RLS binds the owner of the function below too: without this policy it would find nothing. Skipped when the owner bypasses RLS anyway.
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY voice_dial_owner_read ON voice_call_requests FOR SELECT TO %I USING (true)', current_user);
  END IF;
END $$;

CREATE FUNCTION crm_due_voice_dials(p_limit integer) RETURNS TABLE (account_id uuid, request_id uuid, next_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT d.account_id, d.id, d.next_at FROM (
    SELECT r.account_id, r.id, r.next_at, row_number() OVER (PARTITION BY r.account_id ORDER BY r.next_at, r.id) AS place
    FROM voice_call_requests r WHERE r.state = 'waiting' AND r.next_at <= now()) d
  ORDER BY d.place, d.next_at, d.id LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 100)
$$;
REVOKE ALL ON FUNCTION crm_due_voice_dials(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_due_voice_dials(integer) TO bodhinox_worker;
COMMIT;
