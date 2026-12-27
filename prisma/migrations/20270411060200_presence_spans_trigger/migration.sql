-- Backlog 315: the triggers that write member_presence_spans.
--
-- record_presence_span()        on member_presence. A heartbeat every 30 seconds must cost nothing, so the WHEN lets only three things in:
--   Away or Busy set or taken back, a report more than 75 seconds after the last one (Bodhinox was closed in between: the line ends at
--   the last report and a new one starts), and a last report set back (1970: offline). It reads manual_away and manual_busy, never
--   status: that one also turns to away by itself in a hidden tab, so two open tabs would write two lines a minute.
--   Ending the old line and starting the new one are two steps with an error block each: a start that fails must not take the end back,
--   or the time away would count as Online.
--   It must never stop a heartbeat: any error is caught (only its SQLSTATE is logged), and it waits at most half a second for a lock. The
--   lock it does not get ends the step, so a lock that is held costs a heartbeat at most one second. Not caught: a statement_timeout.
--   A line that could not be started is missing until the next change.
-- presence_recording_changed()  on presence_recording. Turned on: whoever is here now gets a line, as their next heartbeats write none.
--   Turned off: every open line ends.
-- Both take one advisory lock per workspace, the first shared and the second alone: a change waits for the reports under way and then sees
-- them, and a report during the change waits for it. The change only tries, it never queues: reports queue behind a waiting change and
-- would give up. After 3 seconds it fails with 55P03 and nothing is changed; try again. Not the row of presence_recording: before the first turning on there is none to lock.
--
-- Rollback: DROP TRIGGER member_presence_span_insert ON member_presence; DROP TRIGGER member_presence_span_update ON member_presence;
-- the functions and tables can stay. If this fails, nothing is applied:
-- prisma migrate resolve --rolled-back 20270411060200_presence_spans_trigger, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION record_presence_span() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, pg_temp SET lock_timeout = '500ms' AS $$
DECLARE
  v_on boolean;
  v_at timestamptz;
  v_here boolean;
  v_status text;
  v_open member_presence_spans%ROWTYPE;
BEGIN
  BEGIN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('presence_recording:' || NEW.account_id, 0));
    SELECT r.enabled INTO v_on FROM presence_recording r WHERE r.account_id = NEW.account_id;
    IF v_on IS NOT TRUE THEN RETURN NULL; END IF;
    v_at := clock_timestamp();
    -- Was the member still here until now? (An insert has no OLD row: no.)
    v_here := COALESCE(OLD.last_seen_at >= v_at - interval '75 seconds', false);
    IF NEW.last_seen_at >= v_at - interval '75 seconds' THEN
      v_status := CASE WHEN NEW.manual_away THEN 'away' WHEN NEW.manual_busy THEN 'busy' ELSE 'online' END;
    END IF;
    SELECT * INTO v_open FROM member_presence_spans s
      WHERE s.account_id = NEW.account_id AND s.user_id = NEW.user_id AND s.ended_at IS NULL;
    IF FOUND THEN
      IF v_here AND v_open.status = v_status THEN RETURN NULL; END IF;
      UPDATE member_presence_spans SET ended_at = GREATEST(v_open.started_at, CASE WHEN v_here THEN v_at ELSE OLD.last_seen_at END)
        WHERE id = v_open.id;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE LOG 'record_presence_span: not ended (%)', SQLSTATE;
    RETURN NULL;
  END;
  IF v_status IS NULL THEN RETURN NULL; END IF;
  BEGIN
    INSERT INTO member_presence_spans(account_id, user_id, status, started_at) VALUES (NEW.account_id, NEW.user_id, v_status, v_at);
  EXCEPTION WHEN OTHERS THEN
    RAISE LOG 'record_presence_span: not started (%)', SQLSTATE;
  END;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION record_presence_span() FROM PUBLIC;

CREATE FUNCTION presence_recording_changed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_at timestamptz;
BEGIN
  WHILE NOT pg_try_advisory_xact_lock(hashtextextended('presence_recording:' || NEW.account_id, 0)) LOOP
    IF clock_timestamp() > statement_timestamp() + interval '3 seconds' THEN
      RAISE EXCEPTION 'presence_recording: busy' USING ERRCODE = '55P03';
    END IF;
    PERFORM pg_sleep(0.02);
  END LOOP;
  v_at := clock_timestamp();
  IF NEW.enabled THEN
    INSERT INTO member_presence_spans(account_id, user_id, status, started_at)
      SELECT p.account_id, p.user_id, CASE WHEN p.manual_away THEN 'away' WHEN p.manual_busy THEN 'busy' ELSE 'online' END, v_at
      FROM member_presence p JOIN account_memberships m ON m.account_id = p.account_id AND m.user_id = p.user_id
      WHERE p.account_id = NEW.account_id AND p.last_seen_at >= v_at - interval '75 seconds'
    ON CONFLICT DO NOTHING;
  ELSE
    UPDATE member_presence_spans s SET ended_at = GREATEST(s.started_at, (SELECT CASE WHEN p.last_seen_at >= v_at - interval '75 seconds' THEN v_at
        ELSE p.last_seen_at END FROM member_presence p WHERE p.account_id = s.account_id AND p.user_id = s.user_id))
      WHERE s.account_id = NEW.account_id AND s.ended_at IS NULL;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION presence_recording_changed() FROM PUBLIC;

CREATE TRIGGER presence_recording_insert AFTER INSERT ON presence_recording -- additive-exception: a table of this release, nothing writes it yet
  FOR EACH ROW EXECUTE FUNCTION presence_recording_changed();
CREATE TRIGGER presence_recording_update AFTER UPDATE OF enabled ON presence_recording -- additive-exception: a table of this release, nothing writes it yet
  FOR EACH ROW WHEN (OLD.enabled IS DISTINCT FROM NEW.enabled) EXECUTE FUNCTION presence_recording_changed();

-- presence_recording_changed() reads who is here as the owner, under FORCE RLS. A superuser or BYPASSRLS owner needs no policy: it would
-- only lock member_presence against every read and write.
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('CREATE POLICY presence_spans_owner_read ON member_presence FOR SELECT TO %I USING (true)', current_user); -- additive-exception: owner-only read policy for presence_recording_changed(), skipped for a superuser owner, brief lock on a small table
  END IF;
END $$;
CREATE TRIGGER member_presence_span_insert AFTER INSERT ON member_presence -- additive-exception: AFTER ROW trigger, brief lock on a small table (lock_timeout 5s); runs on a member's first report only and never raises
  FOR EACH ROW EXECUTE FUNCTION record_presence_span();
CREATE TRIGGER member_presence_span_update AFTER UPDATE ON member_presence -- additive-exception: AFTER ROW trigger, brief lock on a small table (lock_timeout 5s); the WHEN keeps normal heartbeats out and it never raises
  FOR EACH ROW WHEN (OLD.manual_away IS DISTINCT FROM NEW.manual_away OR OLD.manual_busy IS DISTINCT FROM NEW.manual_busy
    OR NEW.last_seen_at > OLD.last_seen_at + interval '75 seconds' OR NEW.last_seen_at < OLD.last_seen_at - interval '75 seconds')
  EXECUTE FUNCTION record_presence_span();

COMMIT;
