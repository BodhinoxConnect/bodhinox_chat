-- v1.1-i: consent history on each contact.
--
-- contact_consent_events: append-only, one row per real change of a contact's consent (channel, kind, state,
--   source, privacy wording version). Written only by the triggers on contacts below, in the statement that changes
--   the consent, so no code path can miss it and a replayed job writes nothing twice. It runs whatever
--   CONSENT_STATUS_V2_ENABLED says. The app and worker roles may read and insert, never update or delete; the rows go
--   with the contact (FK cascade), and a contact merge moves them (crm_merge_contacts follows every FK to contacts).
-- contacts: SMS and privacy consent, recorded for later use. Nothing sends SMS.
-- consent_settings: how much an opt-out stops (marketing = as before) and the label of the current privacy wording.
--
-- The source of a change: the transaction setting app.consent_source when the path sets it, else the contact's own
-- opt_out_source / opt_in_source, else 'system'. app.consent_channel = 'web_chat' marks a website chat form.
--
-- Recording history never stops the change itself: if the insert fails, the failure is raised as a warning (the
-- SQLSTATE only) and the STOP is kept.
--
-- Additive. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270213100000_contact_consent_events.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE contacts
  ADD COLUMN sms_opted_in_at timestamptz,
  ADD COLUMN sms_opted_out_at timestamptz,
  ADD COLUMN privacy_consent_at timestamptz,
  ADD COLUMN privacy_policy_version text;
-- NOT VALID, so the busiest table is not scanned under this lock; the next migration validates it.
ALTER TABLE contacts ADD CONSTRAINT contacts_privacy_policy_version_check
  CHECK (privacy_policy_version IS NULL OR char_length(privacy_policy_version) BETWEEN 1 AND 40) NOT VALID;

ALTER TABLE consent_settings
  ADD COLUMN opt_out_blocks text NOT NULL DEFAULT 'marketing' CHECK (opt_out_blocks IN ('marketing','marketing_and_utility','all_automated')),
  ADD COLUMN policy_version text CHECK (policy_version IS NULL OR (char_length(btrim(policy_version)) >= 1 AND char_length(policy_version) <= 40));

CREATE TABLE contact_consent_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('whatsapp','instagram','web_chat','sms','all')),
  kind text NOT NULL CHECK (kind IN ('marketing','privacy')),
  state text NOT NULL CHECK (state IN ('opted_in','opted_out','unknown')),
  source text NOT NULL CHECK (source IN ('keyword','agent','api','import','form','flow','bulk','system')),
  policy_version text CHECK (policy_version IS NULL OR char_length(policy_version) <= 40),
  actor_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id, contact_id) REFERENCES contacts(account_id, id) ON DELETE CASCADE
);
CREATE INDEX contact_consent_events_contact_idx ON contact_consent_events (account_id, contact_id, created_at DESC);

ALTER TABLE contact_consent_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_consent_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON contact_consent_events FOR SELECT TO bodhinox_app, bodhinox_worker USING (account_id = app_account_id());
CREATE POLICY tenant_insert ON contact_consent_events FOR INSERT TO bodhinox_app, bodhinox_worker WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT ON contact_consent_events TO bodhinox_app, bodhinox_worker;

-- Runs as the updating role under tenant RLS (the two roles that may write contacts).
CREATE FUNCTION record_contact_consent_event() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  src text := NULLIF(current_setting('app.consent_source', true), '');
  actor uuid;
  chan text;
  ver text;
  o_wa_out timestamptz; o_wa_in timestamptz;
  o_ig_out timestamptz; o_ig_in timestamptz;
  o_sms_out timestamptz; o_sms_in timestamptz;
  o_privacy timestamptz; o_privacy_version text;
BEGIN
  IF src NOT IN ('keyword','agent','api','import','form','flow','bulk','system') THEN src := NULL; END IF;
  IF current_setting('app.consent_channel', true) = 'web_chat' THEN chan := 'web_chat'; END IF;
  -- The customer's own message, tap or form: the acting user of those paths is only the workspace owner's id.
  IF src IS NULL OR src NOT IN ('keyword','form','flow') THEN
    actor := CASE WHEN current_setting('app.user_id', true) ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      THEN current_setting('app.user_id', true)::uuid END;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    o_wa_out := OLD.opted_out_at; o_wa_in := OLD.opted_in_at;
    o_ig_out := OLD.instagram_opted_out_at; o_ig_in := OLD.instagram_opted_in_at;
    o_sms_out := OLD.sms_opted_out_at; o_sms_in := OLD.sms_opted_in_at;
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
      ('sms', o_sms_out, o_sms_in, NEW.sms_opted_out_at, NEW.sms_opted_in_at, NULL, NULL)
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
CREATE TRIGGER contacts_consent_event_ins AFTER INSERT ON contacts
  FOR EACH ROW
  WHEN (num_nonnulls(NEW.opted_out_at, NEW.opted_in_at, NEW.instagram_opted_out_at, NEW.instagram_opted_in_at,
    NEW.sms_opted_in_at, NEW.sms_opted_out_at, NEW.privacy_consent_at, NEW.privacy_policy_version) > 0)
  EXECUTE FUNCTION record_contact_consent_event();

-- additive-exception: CREATE TRIGGER takes a brief SHARE ROW EXCLUSIVE lock on contacts, bounded by the 5 s lock_timeout; no rewrite or scan.
CREATE TRIGGER contacts_consent_event_upd AFTER UPDATE OF opted_out_at, opted_in_at, instagram_opted_out_at, instagram_opted_in_at,
    sms_opted_in_at, sms_opted_out_at, privacy_consent_at, privacy_policy_version ON contacts
  FOR EACH ROW
  WHEN ((NEW.opted_out_at, NEW.opted_in_at, NEW.instagram_opted_out_at, NEW.instagram_opted_in_at,
      NEW.sms_opted_in_at, NEW.sms_opted_out_at, NEW.privacy_consent_at, NEW.privacy_policy_version)
    IS DISTINCT FROM (OLD.opted_out_at, OLD.opted_in_at, OLD.instagram_opted_out_at, OLD.instagram_opted_in_at,
      OLD.sms_opted_in_at, OLD.sms_opted_out_at, OLD.privacy_consent_at, OLD.privacy_policy_version))
  EXECUTE FUNCTION record_contact_consent_event();

COMMIT;
