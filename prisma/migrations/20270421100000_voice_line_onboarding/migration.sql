-- ca3-b: a phone number for an outside workspace (AI calling, off by default). Three new tables and new columns on voice_lines.
--
-- voice_line_requests: a workspace asks for a number. An admin adds and cancels it, staff move it on (crm_platform_voice_line_request_set), the
--   worker approves and connects it. A trigger keeps the order of the steps for every role and sets closed_at. No document is stored: only
--   the legal name and the kind of document.
-- voice_provider_accounts: a workspace's own sub-account and application at the phone company. No two workspaces can hold the same id. The
--   ids come from staff only (crm_platform_voice_provider_link); the app role cannot read them.
-- voice_line_declarations: the filing that calls from a line need. Only a super admin writes it, through
--   crm_platform_voice_declaration_set. No other role holds a write grant, the worker neither.
-- voice_lines: what a caller hears when the AI cannot answer, the wish to give the number back (owner only, by trigger: a grant cannot tell
--   the roles of a workspace apart), until when it is paid, and when the phone company no longer had it. forward_allowed_number is the
--   number that was tested; forwarding counts only while it equals forward_number. rent_paid_to is the first day not paid; null pays no rent.
-- The new checks on voice_lines are validated in 20270421100400.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421100000_voice_line_onboarding.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- For every role but the worker, a table owner without a workspace role too.
CREATE FUNCTION voice_lines_release_owner() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF app_write_allowed('owner') IS NOT TRUE THEN RAISE EXCEPTION 'voice_line_release_owner_only' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION voice_lines_release_owner() FROM PUBLIC;

-- Two existing tables are locked until COMMIT: voice_lines here, and accounts by the foreign keys of the new tables below. voice_lines comes
-- first: their keys to it take a weaker lock, and raising that one afterwards could deadlock with a transaction that has read a line and is
-- about to change it.
ALTER TABLE voice_lines
  ADD COLUMN fallback text NOT NULL DEFAULT 'message',
  ADD COLUMN forward_number text,
  ADD COLUMN forward_allowed_number text,
  ADD COLUMN release_requested_at timestamptz,
  ADD COLUMN release_requested_by uuid,
  ADD COLUMN rent_paid_to date,
  ADD COLUMN provider_released_at timestamptz,
  ADD CONSTRAINT voice_lines_fallback_check CHECK (fallback IN ('message', 'forward')) NOT VALID,
  -- Indian mobile numbers only.
  ADD CONSTRAINT voice_lines_forward_number_check CHECK (forward_number ~ '^91[6-9][0-9]{9}$') NOT VALID,
  ADD CONSTRAINT voice_lines_forward_allowed_number_check CHECK (forward_allowed_number ~ '^91[6-9][0-9]{9}$') NOT VALID;
GRANT SELECT (fallback, forward_number, forward_allowed_number, release_requested_at, release_requested_by, rent_paid_to, provider_released_at)
  ON voice_lines TO bodhinox_app;
GRANT UPDATE (fallback, forward_number, release_requested_at, release_requested_by) ON voice_lines TO bodhinox_app;
CREATE TRIGGER voice_lines_release_owner BEFORE UPDATE ON voice_lines -- additive-exception: brief lock on a table that is still almost empty and is altered here anyway
  FOR EACH ROW WHEN (NEW.release_requested_at IS DISTINCT FROM OLD.release_requested_at OR NEW.release_requested_by IS DISTINCT FROM OLD.release_requested_by)
  EXECUTE FUNCTION voice_lines_release_owner();

CREATE TABLE voice_line_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN
    ('submitted', 'checking', 'needs_customer', 'approved', 'connected', 'rejected', 'cancelled')),
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80 AND label = btrim(label)),
  legal_name text NOT NULL CHECK (char_length(legal_name) BETWEEN 1 AND 200 AND legal_name = btrim(legal_name)),
  document_type text NOT NULL CHECK (document_type IN ('gst', 'udyam', 'cin')),
  area text CHECK (area IN ('022', '080')),
  reason_code text CHECK (reason_code ~ '^[a-z_]{1,40}$'),
  line_id uuid,
  emergency_ack_at timestamptz NOT NULL,
  cancelled_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  UNIQUE (account_id, id),
  CONSTRAINT voice_line_requests_line_fkey FOREIGN KEY (account_id, line_id)
    REFERENCES voice_lines (account_id, id) ON DELETE SET NULL (line_id),
  CONSTRAINT voice_line_requests_closed_check CHECK ((status IN ('connected', 'rejected', 'cancelled')) = (closed_at IS NOT NULL)),
  CONSTRAINT voice_line_requests_cancelled_check CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  CONSTRAINT voice_line_requests_rejected_check CHECK (status <> 'rejected' OR reason_code IS NOT NULL)
);
CREATE UNIQUE INDEX voice_line_requests_open_key ON voice_line_requests (account_id) WHERE closed_at IS NULL;
ALTER TABLE voice_line_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_line_requests FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_line_requests FROM PUBLIC;
CREATE POLICY admin_read ON voice_line_requests FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_insert ON voice_line_requests FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_update ON voice_line_requests FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_rows ON voice_line_requests FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT (label, legal_name, document_type, area, emergency_ack_at, created_by), UPDATE (cancelled_at) ON voice_line_requests TO bodhinox_app;
GRANT SELECT, UPDATE (status, line_id, updated_at) ON voice_line_requests TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON voice_line_requests
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Writing cancelled_at is the customer's cancel. closed_at follows the status and cannot be written. A closed request never opens again.
CREATE FUNCTION voice_line_requests_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at THEN
    IF NEW.cancelled_at IS NULL OR OLD.closed_at IS NOT NULL THEN RAISE EXCEPTION 'voice_line_request_move' USING ERRCODE = '22023'; END IF;
    NEW.cancelled_at := now();
    NEW.status := 'cancelled';
  END IF;
  NEW.closed_at := OLD.closed_at;
  IF NEW.status <> OLD.status THEN
    IF NOT (CASE WHEN OLD.closed_at IS NOT NULL THEN false
        WHEN NEW.status IN ('rejected', 'cancelled') THEN true
        WHEN OLD.status = 'submitted' THEN NEW.status = 'checking'
        WHEN OLD.status = 'checking' THEN NEW.status IN ('needs_customer', 'approved')
        WHEN OLD.status = 'needs_customer' THEN NEW.status = 'checking'
        WHEN OLD.status = 'approved' THEN NEW.status = 'connected' AND NEW.line_id IS NOT NULL
        ELSE false END) THEN
      RAISE EXCEPTION 'voice_line_request_move' USING ERRCODE = '22023';
    END IF;
    IF NEW.status IN ('connected', 'rejected', 'cancelled') THEN NEW.closed_at := now(); END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION voice_line_requests_guard() FROM PUBLIC;
CREATE TRIGGER voice_line_requests_guard BEFORE UPDATE ON voice_line_requests
  FOR EACH ROW EXECUTE FUNCTION voice_line_requests_guard();

CREATE TABLE voice_provider_accounts (
  account_id uuid PRIMARY KEY DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'plivo' CHECK (provider IN ('plivo')),
  subaccount_id text UNIQUE CHECK (subaccount_id ~ '^[A-Za-z0-9]{8,40}$'),
  compliance_id text UNIQUE CHECK (compliance_id ~ '^[A-Za-z0-9-]{8,64}$'),
  kyc_status text NOT NULL DEFAULT 'unknown' CHECK (kyc_status IN
    ('unknown', 'draft', 'submitted', 'accepted', 'rejected', 'suspended', 'expired')),
  checked_at timestamptz,
  last_error text CHECK (last_error ~ '^[a-z_]{1,40}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT voice_provider_accounts_kyc_check CHECK (kyc_status = 'unknown' OR (subaccount_id IS NOT NULL AND compliance_id IS NOT NULL))
);
ALTER TABLE voice_provider_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_provider_accounts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_provider_accounts FROM PUBLIC;
CREATE POLICY admin_read ON voice_provider_accounts FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_rows ON voice_provider_accounts FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- Never the two ids.
GRANT SELECT (account_id, kyc_status, checked_at) ON voice_provider_accounts TO bodhinox_app;
GRANT SELECT, UPDATE (kyc_status, checked_at, last_error) ON voice_provider_accounts TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON voice_provider_accounts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE voice_line_declarations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  line_id uuid NOT NULL,
  declared_on date NOT NULL,
  reference text NOT NULL CHECK (char_length(reference) BETWEEN 1 AND 120 AND reference = btrim(reference)),
  recorded_by_email text NOT NULL CHECK (char_length(recorded_by_email) BETWEEN 3 AND 254),
  created_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz,
  withdrawn_by_email text CHECK (char_length(withdrawn_by_email) BETWEEN 3 AND 254),
  UNIQUE (account_id, id),
  CONSTRAINT voice_line_declarations_line_fkey FOREIGN KEY (account_id, line_id) REFERENCES voice_lines (account_id, id) ON DELETE CASCADE,
  CONSTRAINT voice_line_declarations_withdrawn_check CHECK ((withdrawn_at IS NULL) = (withdrawn_by_email IS NULL))
);
CREATE UNIQUE INDEX voice_line_declarations_line_key ON voice_line_declarations (account_id, line_id) WHERE withdrawn_at IS NULL;
ALTER TABLE voice_line_declarations ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_line_declarations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON voice_line_declarations FROM PUBLIC;
CREATE POLICY admin_read ON voice_line_declarations FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_read ON voice_line_declarations FOR SELECT TO bodhinox_worker
  USING (account_id = app_account_id());
GRANT SELECT (account_id, line_id, declared_on, withdrawn_at) ON voice_line_declarations TO bodhinox_app;
GRANT SELECT (id, account_id, line_id, declared_on, reference, created_at, withdrawn_at) ON voice_line_declarations TO bodhinox_worker;

-- FORCE RLS binds the owner of the functions in 20270421100400 too: without these policies the console would silently see and change
-- nothing. Skipped when the owner bypasses RLS anyway. voice_lines is read through ca1-a's voice_line_lookup_owner policy.
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY voice_onboarding_owner_read ON voice_line_requests FOR SELECT TO %I USING (true)', current_user);
    EXECUTE format('CREATE POLICY voice_onboarding_owner_update ON voice_line_requests FOR UPDATE TO %I USING (true) WITH CHECK (true)', current_user);
    EXECUTE format('CREATE POLICY voice_onboarding_owner_read ON voice_provider_accounts FOR SELECT TO %I USING (true)', current_user);
    EXECUTE format('CREATE POLICY voice_onboarding_owner_insert ON voice_provider_accounts FOR INSERT TO %I WITH CHECK (true)', current_user);
    EXECUTE format('CREATE POLICY voice_onboarding_owner_update ON voice_provider_accounts FOR UPDATE TO %I USING (true) WITH CHECK (true)', current_user);
    EXECUTE format('CREATE POLICY voice_onboarding_owner_read ON voice_line_declarations FOR SELECT TO %I USING (true)', current_user);
    EXECUTE format('CREATE POLICY voice_onboarding_owner_insert ON voice_line_declarations FOR INSERT TO %I WITH CHECK (true)', current_user);
    EXECUTE format('CREATE POLICY voice_onboarding_owner_update ON voice_line_declarations FOR UPDATE TO %I USING (true) WITH CHECK (true)', current_user);
  END IF;
END $$;
COMMIT;
