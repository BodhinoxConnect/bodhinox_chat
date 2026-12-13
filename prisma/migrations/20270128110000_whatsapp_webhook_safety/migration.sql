-- WhatsApp webhook safety (Tech Provider batch 2): never lose or misroute a
-- customer's webhook events.
--
-- 1. whatsapp_unroutable_webhooks: a signed webhook entry the worker could not
--    route to a workspace (no workspace holds its WABA or number), could not
--    match to a number, or did not understand. Meta ids, field and event names
--    and counts only: never a message body, name, phone number or other
--    customer content. Deduplicated on (field, entry id, phone number id, event,
--    reason); a row not seen for 30 days is pruned on the next new row, and past
--    500 rows further new keys are counted on a single 'overflow' row, so a
--    noisy sender cannot grow the table without bound. Platform-only: FORCE RLS
--    with an owner policy, no table grants.
--      crm_record_unroutable_webhook(...)   the worker's write; bodhinox_worker only.
--      crm_platform_unroutable_webhooks()   the console's read; bodhinox_platform only.
--
-- 2. One WABA, one workspace. Webhooks for a WABA (templates, account events,
--    quality, alerts) route through crm_resolve_waba_account, which fails closed
--    (no workspace) when connected numbers of the WABA sit in two workspaces, so
--    a split WABA loses all of those events. A unique index cannot express the
--    rule (one workspace may hold several numbers of one WABA) and production
--    may already contain a split WABA, which a constraint would refuse to build
--    on. Instead a BEFORE INSERT/UPDATE trigger checks the rule only when a row
--    newly claims a WABA (a new connected row, a reconnect, a WABA change or a
--    move to another workspace): it takes a transaction-level advisory lock on
--    the WABA id, then looks for a connected row of that WABA in another
--    workspace and raises 'waba_held_elsewhere' if one exists. Two concurrent
--    connects of the same WABA from different workspaces serialize on the lock;
--    the second one's check runs after the first commits and (READ COMMITTED: a
--    fresh snapshot per statement in a volatile function) sees its row, so both
--    cannot win. Existing rows are never rechecked: an existing split keeps
--    working (token refreshes, health updates) and can only shrink. The function
--    is SECURITY DEFINER so it sees every workspace's rows through the owner's
--    migration_owner SELECT policy; it reads nothing else and changes nothing.
--    "Connected" uses the same test as the partial unique index on
--    phone_number_id: not (status 'disconnected' and access_token '').
--    crm_waba_held_elsewhere lets the connect flows refuse early, before any
--    Meta call changes state.
--
-- 3. whatsapp_config.display_phone_number (digits only): Meta's per-number
--    webhooks (phone_number_quality_update, phone_number_name_update, security)
--    name the number by its display phone number, not its id. Filled by the
--    health sync and the manual connect; NULL until then (an event for it is
--    recorded as unroutable rather than guessed). health_event_at: the
--    newest webhook-delivered health event applied to the row, so an older or
--    replayed delivery never overwrites a newer one.
--
-- Additive: one new empty table, four functions, one trigger (checks only
-- future writes), two nullable columns (existing rows NULL, so the CHECK holds).
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------- 1. unroutable webhooks
CREATE TABLE whatsapp_unroutable_webhooks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  field text NOT NULL CHECK (field ~ '^[a-z0-9_]{1,64}$'),
  entry_id text NOT NULL CHECK (entry_id ~ '^[0-9]{0,32}$'),
  phone_number_id text NOT NULL CHECK (phone_number_id ~ '^[0-9]{0,32}$'),
  event text NOT NULL CHECK (event ~ '^[A-Z0-9_]{0,64}$'),
  reason text NOT NULL CHECK (reason IN ('no_workspace', 'no_number', 'unhandled', 'overflow')),
  hits integer NOT NULL DEFAULT 1 CHECK (hits > 0),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (field, entry_id, phone_number_id, event, reason)
);
CREATE INDEX whatsapp_unroutable_webhooks_last_seen_idx ON whatsapp_unroutable_webhooks (last_seen_at DESC);
ALTER TABLE whatsapp_unroutable_webhooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_unroutable_webhooks FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_unroutable_webhooks FROM PUBLIC;
DO $$ BEGIN
  EXECUTE format('CREATE POLICY whatsapp_unroutable_webhooks_owner ON whatsapp_unroutable_webhooks FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- Counts one unroutable entry. Anything that is not a Meta id or enum is stored
-- as '' (or field 'unknown'), so free text can never land here.
CREATE FUNCTION crm_record_unroutable_webhook(p_field text, p_entry_id text, p_phone_number_id text, p_event text, p_reason text)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE
  v_field text := CASE WHEN p_field ~ '^[a-z0-9_]{1,64}$' THEN p_field ELSE 'unknown' END;
  v_entry text := CASE WHEN p_entry_id ~ '^[0-9]{1,32}$' THEN p_entry_id ELSE '' END;
  v_phone text := CASE WHEN p_phone_number_id ~ '^[0-9]{1,32}$' THEN p_phone_number_id ELSE '' END;
  v_event text := CASE WHEN p_event ~ '^[A-Z0-9_]{1,64}$' THEN p_event ELSE '' END;
  v_reason text := CASE WHEN p_reason IN ('no_workspace', 'no_number', 'unhandled') THEN p_reason ELSE 'unhandled' END;
BEGIN
  UPDATE whatsapp_unroutable_webhooks SET hits = LEAST(hits, 2147483646) + 1, last_seen_at = now()
    WHERE field = v_field AND entry_id = v_entry AND phone_number_id = v_phone AND event = v_event AND reason = v_reason;
  IF FOUND THEN RETURN; END IF;
  DELETE FROM whatsapp_unroutable_webhooks WHERE last_seen_at < now() - interval '30 days';
  IF (SELECT count(*) FROM whatsapp_unroutable_webhooks) >= 500 THEN
    v_field := 'overflow'; v_entry := ''; v_phone := ''; v_event := ''; v_reason := 'overflow';
  END IF;
  INSERT INTO whatsapp_unroutable_webhooks AS u (field, entry_id, phone_number_id, event, reason)
  VALUES (v_field, v_entry, v_phone, v_event, v_reason)
  ON CONFLICT (field, entry_id, phone_number_id, event, reason)
  DO UPDATE SET hits = LEAST(u.hits, 2147483646) + 1, last_seen_at = now();
END $$;
REVOKE ALL ON FUNCTION crm_record_unroutable_webhook(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_record_unroutable_webhook(text, text, text, text, text) TO bodhinox_worker;

-- The 100 most recently seen, newest first.
CREATE FUNCTION crm_platform_unroutable_webhooks()
RETURNS TABLE(field text, entry_id text, phone_number_id text, event text, reason text, hits integer,
  first_seen_at timestamptz, last_seen_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT u.field, u.entry_id, u.phone_number_id, u.event, u.reason, u.hits, u.first_seen_at, u.last_seen_at
  FROM whatsapp_unroutable_webhooks u ORDER BY u.last_seen_at DESC, u.id LIMIT 100
$$;
REVOKE ALL ON FUNCTION crm_platform_unroutable_webhooks() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_unroutable_webhooks() TO bodhinox_platform;

-- ---------------------------------------------------------------- 2. one WABA, one workspace
-- True when a workspace other than p_account holds a connected number of the WABA.
CREATE FUNCTION crm_waba_held_elsewhere(p_waba_id text, p_account uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM whatsapp_config w
    WHERE w.waba_id = p_waba_id AND w.account_id <> p_account AND NOT (w.status = 'disconnected' AND w.access_token = ''))
$$;
REVOKE ALL ON FUNCTION crm_waba_held_elsewhere(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_waba_held_elsewhere(text, uuid) TO bodhinox_worker;

CREATE FUNCTION whatsapp_config_waba_single_workspace() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.waba_id IS NULL OR NEW.waba_id = '' OR (NEW.status = 'disconnected' AND NEW.access_token = '') THEN
    RETURN NEW;
  END IF;
  -- Already connected under the same WABA in the same workspace: nothing new is claimed.
  IF TG_OP = 'UPDATE' AND OLD.waba_id IS NOT DISTINCT FROM NEW.waba_id AND OLD.account_id = NEW.account_id
     AND NOT (OLD.status = 'disconnected' AND OLD.access_token = '') THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('whatsapp_config.waba_id'), hashtext(NEW.waba_id));
  IF EXISTS (SELECT 1 FROM whatsapp_config w
      WHERE w.waba_id = NEW.waba_id AND w.account_id <> NEW.account_id AND NOT (w.status = 'disconnected' AND w.access_token = '')) THEN
    RAISE EXCEPTION 'waba_held_elsewhere' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION whatsapp_config_waba_single_workspace() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION whatsapp_config_waba_single_workspace() TO bodhinox_app, bodhinox_auth, bodhinox_worker;
CREATE TRIGGER whatsapp_config_waba_single_workspace
  BEFORE INSERT OR UPDATE OF waba_id, status, access_token, account_id ON whatsapp_config
  FOR EACH ROW EXECUTE FUNCTION whatsapp_config_waba_single_workspace(); -- additive-exception: catalog-only (no rewrite or scan), the brief lock is bounded by lock_timeout; only future writes that newly claim a WABA are checked

-- ---------------------------------------------------------------- 3. per-number webhook matching
ALTER TABLE whatsapp_config ADD COLUMN display_phone_number TEXT
  CONSTRAINT whatsapp_config_display_phone_number_check
  CHECK (display_phone_number IS NULL OR display_phone_number ~ '^[0-9]{4,20}$');
ALTER TABLE whatsapp_config ADD COLUMN health_event_at TIMESTAMPTZ;
