-- v2.2-g: Google Calendar for Bookings (behind GOOGLE_CALENDAR_ENABLED; both tables stay empty while it is off).
--
--   calendar_connections         one member's own Google Calendar in one workspace. refresh_token_encrypted is worker-only:
--                                the app role can write it once, on connect, and never read it. busy_blocks is a short-lived
--                                copy of Google's busy times, [start ms, end ms] pairs only, never a title or a guest.
--                                Disconnecting deletes the row. The key to account_memberships is in the next file.
--   appointment_calendar_events  the Google event of one appointment. event_id is chosen here and saved before Google is
--                                called, so a retry can never make a second event. No key to appointments (they are never
--                                deleted one by one; the key to accounts covers a workspace's deletion).
-- Additive: two new tables.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270318100000_google_calendar, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE calendar_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  provider text NOT NULL DEFAULT 'google' CHECK (provider IN ('google')),
  google_email text NOT NULL CHECK (char_length(google_email) BETWEEN 3 AND 320 AND position('@' IN google_email) > 1),
  refresh_token_encrypted text NOT NULL CHECK (char_length(refresh_token_encrypted) BETWEEN 1 AND 8192),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','error')),
  busy_blocks jsonb NOT NULL DEFAULT '[]',
  busy_from timestamptz,
  busy_to timestamptz,
  busy_fetched_at timestamptz,
  busy_claimed_until timestamptz,
  last_read_error_code text CHECK (last_read_error_code ~ '^[a-z0-9_]{1,64}$'),
  last_read_error_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, user_id)
);

CREATE TABLE appointment_calendar_events (
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  appointment_id uuid NOT NULL,
  connection_id uuid,
  event_id text CHECK (event_id ~ '^[a-v0-9]{5,64}$'),
  -- Goes up only when the event must be made anew (another calendar, or the person deleted it in Google).
  generation integer NOT NULL DEFAULT 0 CHECK (generation BETWEEN 0 AND 9999),
  sync_state text NOT NULL DEFAULT 'pending' CHECK (sync_state IN ('pending','active','deleted','error')),
  synced_version integer,
  synced_start_at timestamptz,
  synced_end_at timestamptz,
  -- Google could not be read when this appointment was booked and nobody has been warned yet.
  busy_unchecked_at timestamptz,
  claim_id uuid,
  claimed_until timestamptz,
  last_error_code text CHECK (last_error_code ~ '^[a-z0-9_]{1,64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, appointment_id),
  FOREIGN KEY (account_id, connection_id) REFERENCES calendar_connections(account_id, id) ON DELETE CASCADE
);
CREATE INDEX appointment_calendar_events_connection ON appointment_calendar_events (account_id, connection_id);

ALTER TABLE calendar_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE calendar_connections FORCE ROW LEVEL SECURITY;
ALTER TABLE appointment_calendar_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointment_calendar_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON calendar_connections, appointment_calendar_events FROM PUBLIC;

CREATE POLICY tenant_read ON calendar_connections FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
-- A member connects and disconnects only their own calendar, never a colleague's.
CREATE POLICY own_write ON calendar_connections FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id() AND app_write_allowed('agent'))
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id() AND app_write_allowed('agent'));
CREATE POLICY worker_write ON calendar_connections FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- Every column but the token.
GRANT SELECT (id, account_id, user_id, provider, google_email, status, busy_blocks, busy_from, busy_to, busy_fetched_at,
  busy_claimed_until, last_read_error_code, last_read_error_at, created_at, updated_at) ON calendar_connections TO bodhinox_app;
GRANT INSERT (account_id, user_id, provider, google_email, refresh_token_encrypted, status) ON calendar_connections TO bodhinox_app;
GRANT DELETE ON calendar_connections TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON calendar_connections TO bodhinox_worker;

CREATE POLICY tenant_read ON appointment_calendar_events FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_write ON appointment_calendar_events FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON appointment_calendar_events TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON appointment_calendar_events TO bodhinox_worker;

CREATE TRIGGER set_updated_at BEFORE UPDATE ON calendar_connections
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER set_updated_at BEFORE UPDATE ON appointment_calendar_events
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
