-- v2.3-g: a real change of the Messenger consent writes its row in the consent history, like every other channel.
-- The function is the one of 20270315200300_consent_source_popup (the newest) with the Messenger columns added; a STOP is kept also
-- when its history cannot be written. The two triggers of 20270213100000 also fire on the new columns; replacing them in place
-- leaves no moment without them and does not block reads of contacts.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270416100800_consent_trigger_messenger.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION record_contact_consent_event() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  src text := NULLIF(current_setting('app.consent_source', true), '');
  actor uuid;
  chan text;
  ver text;
  o_wa_out timestamptz; o_wa_in timestamptz;
  o_ig_out timestamptz; o_ig_in timestamptz;
  o_sms_out timestamptz; o_sms_in timestamptz;
  o_ms_out timestamptz; o_ms_in timestamptz;
  o_privacy timestamptz; o_privacy_version text;
BEGIN
  IF src NOT IN ('keyword','agent','api','import','form','flow','bulk','system','popup') THEN src := NULL; END IF;
  IF current_setting('app.consent_channel', true) = 'web_chat' THEN chan := 'web_chat'; END IF;
  -- The customer's own message, tap or form: the acting user of those paths is only the workspace owner's id.
  IF src IS NULL OR src NOT IN ('keyword','form','flow','popup') THEN
    actor := CASE WHEN current_setting('app.user_id', true) ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      THEN current_setting('app.user_id', true)::uuid END;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    o_wa_out := OLD.opted_out_at; o_wa_in := OLD.opted_in_at;
    o_ig_out := OLD.instagram_opted_out_at; o_ig_in := OLD.instagram_opted_in_at;
    o_sms_out := OLD.sms_opted_out_at; o_sms_in := OLD.sms_opted_in_at;
    o_ms_out := OLD.messenger_opted_out_at; o_ms_in := OLD.messenger_opted_in_at;
    o_privacy := OLD.privacy_consent_at; o_privacy_version := OLD.privacy_policy_version;
  END IF;
  SELECT s.policy_version INTO ver FROM consent_settings s WHERE s.account_id = NEW.account_id;

  -- One row per channel whose state really changed: a first opt-out; else, with no opt-out left, one that was
  -- cleared or a first opt-in. A repeated STOP or START matches neither.
  INSERT INTO contact_consent_events (account_id, contact_id, channel, kind, state, source, policy_version, actor_user_id)
  SELECT NEW.account_id, NEW.id, c.channel, 'marketing', c.state, COALESCE(src, c.own_source, 'system'),
    CASE WHEN c.state = 'opted_in' THEN ver END, actor
  FROM (
    SELECT v.channel,
      CASE WHEN v.n_out IS NOT NULL THEN 'opted_out' WHEN v.n_in IS NOT NULL THEN 'opted_in' ELSE 'unknown' END AS state,
      CASE WHEN v.n_out IS NOT NULL THEN v.out_source WHEN v.n_in IS NOT NULL THEN v.in_source END AS own_source
    FROM (VALUES
      ('whatsapp', o_wa_out, o_wa_in, NEW.opted_out_at, NEW.opted_in_at, NEW.opt_out_source, NEW.opt_in_source),
      ('instagram', o_ig_out, o_ig_in, NEW.instagram_opted_out_at, NEW.instagram_opted_in_at, NULL, NULL),
      ('sms', o_sms_out, o_sms_in, NEW.sms_opted_out_at, NEW.sms_opted_in_at, NULL, NULL),
      ('messenger', o_ms_out, o_ms_in, NEW.messenger_opted_out_at, NEW.messenger_opted_in_at, NULL, NULL)
    ) AS v(channel, o_out, o_in, n_out, n_in, out_source, in_source)
    WHERE (v.n_out IS NOT NULL AND v.o_out IS NULL)
      OR (v.n_out IS NULL AND (v.o_out IS NOT NULL OR (v.o_in IS NULL AND v.n_in IS NOT NULL)))
  ) c;

  IF NEW.privacy_consent_at IS DISTINCT FROM o_privacy OR NEW.privacy_policy_version IS DISTINCT FROM o_privacy_version THEN
    INSERT INTO contact_consent_events (account_id, contact_id, channel, kind, state, source, policy_version, actor_user_id)
    VALUES (NEW.account_id, NEW.id, COALESCE(chan, 'all'), 'privacy',
      CASE WHEN NEW.privacy_consent_at IS NOT NULL THEN 'opted_in' ELSE 'unknown' END,
      COALESCE(src, 'system'), NEW.privacy_policy_version, actor);
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- A STOP must never be lost because its history could not be written.
  RAISE WARNING 'contact consent history not written (%)', SQLSTATE;
  RETURN NULL;
END $$;

-- additive-exception: CREATE TRIGGER takes a brief SHARE ROW EXCLUSIVE lock on contacts, bounded by the 5 s lock_timeout; no rewrite or scan.
CREATE OR REPLACE TRIGGER contacts_consent_event_ins AFTER INSERT ON contacts
  FOR EACH ROW
  WHEN (num_nonnulls(NEW.opted_out_at, NEW.opted_in_at, NEW.instagram_opted_out_at, NEW.instagram_opted_in_at,
    NEW.sms_opted_in_at, NEW.sms_opted_out_at, NEW.messenger_opted_out_at, NEW.messenger_opted_in_at,
    NEW.privacy_consent_at, NEW.privacy_policy_version) > 0)
  EXECUTE FUNCTION record_contact_consent_event();

-- additive-exception: CREATE TRIGGER takes a brief SHARE ROW EXCLUSIVE lock on contacts, bounded by the 5 s lock_timeout; no rewrite or scan.
CREATE OR REPLACE TRIGGER contacts_consent_event_upd AFTER UPDATE OF opted_out_at, opted_in_at, instagram_opted_out_at, instagram_opted_in_at,
    sms_opted_in_at, sms_opted_out_at, messenger_opted_out_at, messenger_opted_in_at, privacy_consent_at, privacy_policy_version ON contacts
  FOR EACH ROW
  WHEN ((NEW.opted_out_at, NEW.opted_in_at, NEW.instagram_opted_out_at, NEW.instagram_opted_in_at,
      NEW.sms_opted_in_at, NEW.sms_opted_out_at, NEW.messenger_opted_out_at, NEW.messenger_opted_in_at,
      NEW.privacy_consent_at, NEW.privacy_policy_version)
    IS DISTINCT FROM (OLD.opted_out_at, OLD.opted_in_at, OLD.instagram_opted_out_at, OLD.instagram_opted_in_at,
      OLD.sms_opted_in_at, OLD.sms_opted_out_at, OLD.messenger_opted_out_at, OLD.messenger_opted_in_at,
      OLD.privacy_consent_at, OLD.privacy_policy_version))
  EXECUTE FUNCTION record_contact_consent_event();

COMMIT;
