-- v1.4-n: the public status page (STATUS_PAGE_ENABLED, off). Four new tables; nothing existing is altered.
--   status_incidents         what staff post: title, parts of the product, impact, phase. published_at NULL = draft.
--   status_incident_updates  the messages of one incident, oldest first, each with the impact and the parts affected from then
--                            on (the 90-day history is read from these). notify: subscribers were emailed about it.
--   status_subscribers       email addresses that asked for incident emails; confirmed_at NULL = not confirmed yet, never
--                            emailed about incidents. Unsubscribing deletes the row (and, by cascade, its deliveries).
--   status_deliveries        one row per update and subscriber: the send-once record of each email.
-- No tenant data in any of them. RLS is enabled and forced: the owner (the definers of the next migration) and the
-- worker (the two email jobs and the retention sweep) only. The app, auth and platform roles get no table grant.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE status_incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL CHECK (char_length(title) BETWEEN 3 AND 120 AND title !~ '[[:cntrl:]]'),
  components text[] NOT NULL CHECK (cardinality(components) BETWEEN 1 AND 7
    AND components <@ ARRAY['app','whatsapp','instagram','web_chat','automations','shop','api']::text[]),
  impact text NOT NULL CHECK (impact IN ('degraded','partial_outage','major_outage')),
  phase text NOT NULL CHECK (phase IN ('investigating','identified','monitoring','resolved')),
  started_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  resolved_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_by_email text NOT NULL CHECK (char_length(created_by_email) BETWEEN 3 AND 254 AND created_by_email LIKE '%@%'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((phase = 'resolved') = (resolved_at IS NOT NULL)),
  CHECK (resolved_at IS NULL OR (published_at IS NOT NULL AND resolved_at >= started_at))
);
CREATE INDEX status_incidents_started_idx ON status_incidents(started_at DESC);

CREATE TABLE status_incident_updates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL REFERENCES status_incidents(id) ON DELETE CASCADE,
  phase text NOT NULL CHECK (phase IN ('investigating','identified','monitoring','resolved')),
  impact text NOT NULL CHECK (impact IN ('degraded','partial_outage','major_outage')),
  components text[] NOT NULL CHECK (cardinality(components) BETWEEN 1 AND 7
    AND components <@ ARRAY['app','whatsapp','instagram','web_chat','automations','shop','api']::text[]),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000 AND body !~ '[\x01-\x09\x0b-\x1f\x7f]'),
  notify boolean NOT NULL DEFAULT false,
  created_by_email text NOT NULL CHECK (char_length(created_by_email) BETWEEN 3 AND 254 AND created_by_email LIKE '%@%'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX status_incident_updates_incident_idx ON status_incident_updates(incident_id, created_at);

CREATE TABLE status_subscribers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 254 AND email LIKE '%@%'),
  locale text NOT NULL DEFAULT 'en' CHECK (locale ~ '^[a-z]{2}$'),
  confirmed_at timestamptz,
  confirm_requested_at timestamptz NOT NULL DEFAULT now(),
  -- Set just before the confirmation email is sent: one email per request.
  confirm_claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE status_deliveries (
  update_id uuid NOT NULL REFERENCES status_incident_updates(id) ON DELETE CASCADE,
  subscriber_id uuid NOT NULL REFERENCES status_subscribers(id) ON DELETE CASCADE,
  -- sending: claimed and not settled (a crash leaves it so, and nothing sends it again). unclear: it may have arrived.
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','sent','unclear','failed','skipped')),
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (update_id, subscriber_id)
);
CREATE INDEX status_deliveries_subscriber_idx ON status_deliveries(subscriber_id);

ALTER TABLE status_incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE status_incidents FORCE ROW LEVEL SECURITY;
REVOKE ALL ON status_incidents FROM PUBLIC;
ALTER TABLE status_incident_updates ENABLE ROW LEVEL SECURITY;
ALTER TABLE status_incident_updates FORCE ROW LEVEL SECURITY;
REVOKE ALL ON status_incident_updates FROM PUBLIC;
ALTER TABLE status_subscribers ENABLE ROW LEVEL SECURITY;
ALTER TABLE status_subscribers FORCE ROW LEVEL SECURITY;
REVOKE ALL ON status_subscribers FROM PUBLIC;
ALTER TABLE status_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE status_deliveries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON status_deliveries FROM PUBLIC;

-- FORCE RLS binds the definer functions too, so the owner needs a policy.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['status_incidents','status_incident_updates','status_subscribers','status_deliveries'] LOOP
    EXECUTE format('CREATE POLICY status_owner ON %I FOR ALL TO %I USING (true) WITH CHECK (true)', t, current_user);
  END LOOP;
END $$;

CREATE POLICY status_worker_read ON status_incidents FOR SELECT TO bodhinox_worker USING (true);
CREATE POLICY status_worker_read ON status_incident_updates FOR SELECT TO bodhinox_worker USING (true);
CREATE POLICY status_worker_rows ON status_subscribers FOR ALL TO bodhinox_worker USING (true) WITH CHECK (true);
CREATE POLICY status_worker_rows ON status_deliveries FOR ALL TO bodhinox_worker USING (true) WITH CHECK (true);
GRANT SELECT ON status_incidents, status_incident_updates TO bodhinox_worker;
GRANT SELECT, DELETE, UPDATE (confirm_claimed_at) ON status_subscribers TO bodhinox_worker;
GRANT SELECT, DELETE, UPDATE (status, attempts, updated_at) ON status_deliveries TO bodhinox_worker;

COMMIT;
