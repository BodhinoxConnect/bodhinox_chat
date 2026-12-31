-- Backlog 312 (campaign reports): when a campaign was paused, went on or was cancelled.
--
-- broadcast_state_events  one line per change; only the triggers of 20270411070200 write it, no role may insert or change a line.
--   state    the campaign's new status: paused, cancelled, or what a paused one became (sending, sent, ...)
--   reason   broadcasts.pause_reason at that moment, free text: a new reason needs no change here. Empty: a person pressed Pause.
--   user_id  the member whose request changed it; empty when it was the system
-- Every member reads the lines of their workspace; the worker deletes those older than 400 days (data-retention.ts).
-- broadcast_state_history_since()  when this migration ran: nothing older was recorded, and the page says so.
-- The key to the campaign, which also removes the lines of a deleted one, comes in 20270411070100.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270411070000_broadcast_state_events, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE broadcast_state_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL,
  broadcast_id uuid NOT NULL,
  state text NOT NULL,
  reason text,
  user_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX broadcast_state_events_campaign_idx ON broadcast_state_events (account_id, broadcast_id, created_at);

ALTER TABLE broadcast_state_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE broadcast_state_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON broadcast_state_events FROM PUBLIC;
CREATE POLICY tenant_read ON broadcast_state_events FOR SELECT TO bodhinox_app, bodhinox_worker USING (account_id = app_account_id());
CREATE POLICY worker_delete ON broadcast_state_events FOR DELETE TO bodhinox_worker USING (account_id = app_account_id());
GRANT SELECT ON broadcast_state_events TO bodhinox_app;
GRANT SELECT, DELETE ON broadcast_state_events TO bodhinox_worker;

DO $$ BEGIN
  -- For the trigger function only, which runs as the owner and takes the workspace from the campaign's own row.
  EXECUTE format('CREATE POLICY broadcast_state_events_owner ON broadcast_state_events FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
  EXECUTE format('CREATE FUNCTION broadcast_state_history_since() RETURNS timestamptz LANGUAGE sql STABLE SET search_path = public, pg_temp AS %L',
    format('SELECT %L::timestamptz', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')));
END $$;
REVOKE ALL ON FUNCTION broadcast_state_history_since() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION broadcast_state_history_since() TO bodhinox_app;

COMMIT;
