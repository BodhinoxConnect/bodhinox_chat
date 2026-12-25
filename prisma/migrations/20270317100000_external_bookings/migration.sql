-- v2.2-h: bookings made in Calendly and Zoho Bookings, saved as read-only appointments.
--
-- external_booking_connections: one row per connected booking app. The app posts to /api/hooks/bookings/<app>/<token>;
--   the token is stored as a SHA-256 hash the app role can never read, and Calendly's signing key is stored encrypted
--   and is not readable by the app role either. service_id and location_id have no foreign key on purpose: they are
--   re-checked at save and at each delivery, and this migration then locks one parent table (accounts) only.
-- external_booking_refs: the booking app's own id -> our appointment. A Calendly reschedule gives one appointment a
--   second id; a NULL appointment_id marks a booking cancelled before it was ever saved. No posted body, phone number
--   or name is stored in either table.
--
-- New tables only; inert while EXTERNAL_BOOKINGS_ENABLED is off. If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270317100000_external_bookings.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE external_booking_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('calendly','zoho_bookings')),
  name text NOT NULL CHECK (char_length(btrim(name)) >= 1 AND char_length(name) <= 80),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  token_prefix text NOT NULL CHECK (char_length(token_prefix) BETWEEN 8 AND 16),
  enabled boolean NOT NULL DEFAULT true,
  service_id uuid NOT NULL,
  location_id uuid NOT NULL,
  default_country_code text CHECK (default_country_code ~ '^[1-9][0-9]{0,2}$'),
  phone_field text CHECK (char_length(phone_field) BETWEEN 1 AND 120),
  signing_key_enc text,
  calendly_scope text CHECK (calendly_scope IN ('organization','user')),
  calendly_subscription_uri text CHECK (char_length(calendly_subscription_uri) <= 200),
  -- Whose bookings Calendly sends (Calendly's own ids): two connections covering the same ones would save each booking twice.
  calendly_organization_uri text CHECK (char_length(calendly_organization_uri) <= 200),
  calendly_user_uri text CHECK (char_length(calendly_user_uri) <= 200),
  hourly_cap integer NOT NULL DEFAULT 500 CHECK (hourly_cap BETWEEN 1 AND 5000),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_received_at timestamptz,
  last_saved_at timestamptz,
  last_problem text CHECK (last_problem ~ '^[a-z_]{1,40}$'),
  last_problem_at timestamptz,
  UNIQUE (account_id, id),
  CHECK ((provider = 'calendly') = (signing_key_enc IS NOT NULL)),
  CHECK (provider <> 'calendly' OR (calendly_scope IS NOT NULL AND calendly_organization_uri IS NOT NULL AND calendly_user_uri IS NOT NULL))
);

CREATE TABLE external_booking_refs (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  external_id text NOT NULL CHECK (char_length(external_id) BETWEEN 1 AND 300),
  -- NULL: cancelled in the booking app before it was ever saved here. The foreign key comes in 20270317100100.
  appointment_id uuid,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, connection_id, external_id),
  FOREIGN KEY (account_id, connection_id) REFERENCES external_booking_connections(account_id, id) ON DELETE CASCADE
);
CREATE INDEX external_booking_refs_appointment_idx ON external_booking_refs (account_id, appointment_id) WHERE appointment_id IS NOT NULL;

ALTER TABLE external_booking_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_booking_connections FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON external_booking_connections FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON external_booking_connections FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_touch ON external_booking_connections FOR UPDATE TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- Every column but token_hash and signing_key_enc.
GRANT SELECT (id, account_id, provider, name, token_prefix, enabled, service_id, location_id, default_country_code,
  phone_field, calendly_scope, calendly_subscription_uri, calendly_organization_uri, calendly_user_uri, hourly_cap, created_by, created_at, updated_at,
  last_received_at, last_saved_at, last_problem, last_problem_at)
  ON external_booking_connections TO bodhinox_app;
GRANT INSERT, DELETE ON external_booking_connections TO bodhinox_app;
GRANT UPDATE (name, enabled, service_id, location_id, default_country_code, phone_field, updated_at)
  ON external_booking_connections TO bodhinox_app;
GRANT SELECT ON external_booking_connections TO bodhinox_worker;
GRANT UPDATE (last_received_at, last_saved_at, last_problem, last_problem_at) ON external_booking_connections TO bodhinox_worker;

ALTER TABLE external_booking_refs ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_booking_refs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON external_booking_refs FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON external_booking_refs FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON external_booking_refs TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON external_booking_refs TO bodhinox_worker;

-- The only cross-tenant lookup the public route needs: token hash -> connection. Disabled ones too, so the route can
-- answer 200 and write nothing instead of telling the booking app that the address is gone.
CREATE FUNCTION resolve_external_booking_connection(p_token_hash text)
RETURNS TABLE (connection_id uuid, account_id uuid, provider text, enabled boolean, hourly_cap integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT c.id, c.account_id, c.provider, c.enabled, c.hourly_cap
  FROM external_booking_connections c WHERE c.token_hash = p_token_hash
$$;
-- FORCE RLS applies to the owner too; this policy grants the definer its projection.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY external_booking_connections_migration_owner ON external_booking_connections FOR SELECT TO %I USING (true)', current_user);
END $$;
REVOKE ALL ON FUNCTION resolve_external_booking_connection(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_external_booking_connection(text) TO bodhinox_worker;

COMMIT;
