-- Backlog 276: CleverTap connection, off by default (CLEVERTAP_ENABLED).
--
-- clevertap_connections  one CleverTap project per workspace: the region (a fixed list), the encrypted passcode, the webhook address key and
--                        the SHA-256 of the webhook secret (passcode and hash are readable by the worker role only), and what may be sent.
-- clevertap_outbox       what still has to go out: "this contact changed" and chosen events (ids, codes, amounts; never a text or a number).
--                        Append only, so two writers never wait for each other. The worker builds a profile from the contact as it is then.
-- clevertap_deletions    profiles CleverTap still has to be asked to delete (our contact id, nothing else), written when a contact goes.
-- clevertap_receipts     one row per person in a webhook call, once per call; the mapped values are cleared when it settles.
--
-- The collecting triggers write only for a workspace with an active connection, and nobody can connect while the switch is off: every other
-- workspace pays one index lookup. They are SECURITY DEFINER because no role but the worker may touch these tables, and a failure inside
-- them never fails the message, order or contact it is about. No foreign key to contacts or conversations: a busy chat is never locked for this.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270502500000_clevertap.
-- The triggers come in 20270502500010 to 20270502500040, one table each. Rollback by hand: drop the six triggers named clevertap_*; tables and
-- functions can stay.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE clevertap_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL UNIQUE DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'key_invalid')),
  -- The API host is built from this and nothing else.
  region text NOT NULL CHECK (region IN ('in1', 'sg1', 'us1', 'aps3', 'mec1', 'eu1')),
  project_id text NOT NULL CHECK (project_id ~ '^[A-Za-z0-9-]{5,40}$'),
  passcode_enc text NOT NULL CHECK (char_length(passcode_enc) BETWEEN 1 AND 4096),
  hook_key text NOT NULL UNIQUE CHECK (hook_key ~ '^[A-Za-z0-9_-]{32}$'),
  hook_secret_hash text NOT NULL CHECK (hook_secret_hash ~ '^[0-9a-f]{64}$'),
  fields text[] NOT NULL DEFAULT ARRAY['name','phone','email','tags','opt_in']
    CHECK (fields <@ ARRAY['name','phone','email','city','tags','opt_in']),
  events text[] NOT NULL DEFAULT '{}' CHECK (events <@ ARRAY['message_in','message_status','order','form']),
  take_opt_outs boolean NOT NULL DEFAULT false,
  -- "Send all contacts": running after this contact id.
  backfill_running boolean NOT NULL DEFAULT false,
  backfill_after uuid,
  backfilled_at timestamptz,
  failure_count integer NOT NULL DEFAULT 0,
  refused_count integer NOT NULL DEFAULT 0,
  next_push_at timestamptz NOT NULL DEFAULT now(),
  last_pushed_at timestamptz,
  last_received_at timestamptz,
  last_error_code text CHECK (last_error_code ~ '^[a-z_]{1,40}$'),
  connected_by uuid,
  connected_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE clevertap_outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('profile', 'event')),
  contact_id uuid,
  conversation_id uuid,
  event text CHECK (event ~ '^[a-z_.]{1,40}$'),
  data jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 4096),
  -- unclear: the answer to an event upload was lost; it is never sent again by itself.
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'sending', 'unclear')),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  CHECK (contact_id IS NOT NULL OR conversation_id IS NOT NULL),
  CHECK ((kind = 'event') = (event IS NOT NULL))
);
CREATE INDEX clevertap_outbox_next_idx ON clevertap_outbox (account_id, state, kind, id);

CREATE TABLE clevertap_deletions (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- CleverTap refused the request: it waits for an admin to connect again, and holds up nothing else.
  refused_at timestamptz,
  PRIMARY KEY (account_id, contact_id)
);

CREATE TABLE clevertap_receipts (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  dedupe_key text NOT NULL CHECK (dedupe_key ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'done', 'skipped', 'failed')),
  reason text CHECK (reason ~ '^[a-z_]{1,40}$'),
  fields jsonb CHECK (fields IS NULL OR (jsonb_typeof(fields) = 'object' AND octet_length(fields::text) <= 8192)),
  received_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  UNIQUE (account_id, dedupe_key)
);
CREATE INDEX clevertap_receipts_list_idx ON clevertap_receipts (account_id, received_at DESC);
CREATE INDEX clevertap_receipts_open_idx ON clevertap_receipts (account_id) WHERE fields IS NOT NULL;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['clevertap_connections', 'clevertap_outbox', 'clevertap_deletions', 'clevertap_receipts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', t);
    EXECUTE format('CREATE POLICY worker_all ON %I FOR ALL TO bodhinox_worker
      USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO bodhinox_worker', t);
    -- FORCE RLS applies to the owner of the definer functions below too.
    EXECUTE format('CREATE POLICY clevertap_migration_owner ON %I FOR ALL TO %I USING (true) WITH CHECK (true)', t, current_user);
  END LOOP;
END $$;
CREATE POLICY tenant_read ON clevertap_connections FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
-- Every column except passcode_enc and hook_secret_hash; no writes.
GRANT SELECT (id, account_id, status, region, project_id, hook_key, fields, events, take_opt_outs, backfill_running, backfill_after, backfilled_at,
  failure_count, refused_count, next_push_at, last_pushed_at, last_received_at, last_error_code, connected_by, connected_at, created_at, updated_at)
  ON clevertap_connections TO bodhinox_app;
CREATE POLICY admin_read ON clevertap_receipts FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
-- Never the mapped values or the dedupe key.
GRANT SELECT (id, account_id, status, reason, received_at, settled_at) ON clevertap_receipts TO bodhinox_app;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON clevertap_connections FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- One row for the worker, when this workspace has an active connection that wants it. p_wanted NULL: a profile.
CREATE FUNCTION clevertap_collect(p_account uuid, p_contact uuid, p_conversation uuid, p_wanted text, p_event text, p_data jsonb, p_at timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- First and outside the block below: for everybody else this is one lookup and no subtransaction.
  IF NOT EXISTS (SELECT 1 FROM clevertap_connections c WHERE c.account_id = p_account AND c.status = 'active'
      AND (p_wanted IS NULL OR p_wanted = ANY(c.events))) THEN RETURN; END IF;
  BEGIN
  INSERT INTO clevertap_outbox(account_id, kind, contact_id, conversation_id, event, data, occurred_at)
  SELECT c.account_id, CASE WHEN p_wanted IS NULL THEN 'profile' ELSE 'event' END, p_contact, p_conversation, p_event,
    COALESCE(p_data, '{}'::jsonb), COALESCE(p_at, now())
  FROM clevertap_connections c
  WHERE c.account_id = p_account AND c.status = 'active' AND (p_wanted IS NULL OR p_wanted = ANY(c.events));
  EXCEPTION WHEN OTHERS THEN
    RAISE LOG 'clevertap_collect: not collected (%)', SQLSTATE;
  END;
END $$;

CREATE FUNCTION clevertap_contact_changed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM clevertap_collect(NEW.account_id, NEW.id, NULL, NULL, NULL, NULL, NULL);
  RETURN NULL;
END $$;

-- A contact that goes (erased, deleted or merged away): nothing more is sent about it, its waiting webhook values go, and CleverTap is asked
-- to delete the profile we made. From accounts: when the whole workspace is being deleted there is nobody left to ask for.
CREATE FUNCTION clevertap_contact_gone() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM clevertap_connections c WHERE c.account_id = OLD.account_id) THEN RETURN NULL; END IF;
  DELETE FROM clevertap_outbox WHERE account_id = OLD.account_id AND contact_id = OLD.id;
  UPDATE clevertap_receipts SET fields = NULL, status = 'skipped', reason = 'contact_unknown', settled_at = now()
    WHERE account_id = OLD.account_id AND fields IS NOT NULL
      AND (fields->>'contactId' = OLD.id::text OR ltrim(fields->>'phone', '+') = OLD.phone_normalized);
  INSERT INTO clevertap_deletions(account_id, contact_id)
    SELECT a.id, OLD.id FROM accounts a WHERE a.id = OLD.account_id ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;

CREATE FUNCTION clevertap_tag_changed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN PERFORM clevertap_collect(NEW.account_id, NEW.contact_id, NULL, NULL, NULL, NULL, NULL);
  ELSE PERFORM clevertap_collect(OLD.account_id, OLD.contact_id, NULL, NULL, NULL, NULL, NULL); END IF;
  RETURN NULL;
END $$;

-- Direction, state and time only: never the text, the file or the number.
CREATE FUNCTION clevertap_message_changed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.coexistence_origin = 'history' THEN RETURN NULL; END IF;
  IF NEW.sender_type = 'customer' THEN
    IF TG_OP = 'INSERT' THEN
      PERFORM clevertap_collect(NEW.account_id, NULL, NEW.conversation_id, 'message_in', 'message.received', NULL, NULL);
    END IF;
  ELSIF NEW.status IN ('sent', 'delivered', 'read', 'failed') AND (TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status) THEN
    PERFORM clevertap_collect(NEW.account_id, NULL, NEW.conversation_id, 'message_status', 'message.' || NEW.status, NULL, NULL);
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION clevertap_domain_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM clevertap_collect(NEW.account_id, NEW.contact_id, NULL, CASE WHEN NEW.type = 'form.submitted' THEN 'form' ELSE 'order' END,
    NEW.type, NEW.data, NEW.occurred_at);
  RETURN NULL;
END $$;

-- The public webhook's only cross-tenant lookup, and the scheduler's.
CREATE FUNCTION clevertap_hook(p_key text) RETURNS TABLE(account_id uuid, secret_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT c.account_id, c.hook_secret_hash FROM clevertap_connections c WHERE c.hook_key = p_key
$$;
CREATE FUNCTION clevertap_due() RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT c.account_id FROM clevertap_connections c
  WHERE c.status = 'active' AND c.next_push_at <= now() AND (c.backfill_running
    OR EXISTS (SELECT 1 FROM clevertap_deletions d WHERE d.account_id = c.account_id AND d.refused_at IS NULL)
    OR EXISTS (SELECT 1 FROM clevertap_outbox o WHERE o.account_id = c.account_id AND o.state IN ('queued', 'sending')))
  ORDER BY c.next_push_at LIMIT 2000
$$;
REVOKE ALL ON FUNCTION clevertap_collect(uuid, uuid, uuid, text, text, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION clevertap_contact_changed() FROM PUBLIC;
REVOKE ALL ON FUNCTION clevertap_contact_gone() FROM PUBLIC;
REVOKE ALL ON FUNCTION clevertap_tag_changed() FROM PUBLIC;
REVOKE ALL ON FUNCTION clevertap_message_changed() FROM PUBLIC;
REVOKE ALL ON FUNCTION clevertap_domain_event() FROM PUBLIC;
REVOKE ALL ON FUNCTION clevertap_hook(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION clevertap_due() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clevertap_hook(text), clevertap_due() TO bodhinox_worker;

COMMIT;
