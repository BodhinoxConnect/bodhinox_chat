-- Backlog 312: the triggers that write broadcast_state_events. They write also while CAMPAIGN_REPORTS_ENABLED is off, so that the
-- history exists when it is turned on.
--
-- Two, because a campaign on a template in review is created paused. The WHEN keeps everything else out of the function: counters,
-- locks and a status written again with the same value never call it, and neither do starting and finishing. A line is written when a
-- campaign becomes paused or cancelled, and when a paused one becomes anything else, which ends the pause.
--
-- It runs inside the statement that pauses or sends a campaign, so it must never stop it: every error is caught (only its SQLSTATE is
-- logged). It waits at most 50 ms for a lock, for each campaign: a number that fails pauses all its campaigns in one transaction. It
-- reads no table. A line that could not be written is missing.
-- The person: an automatic pause can run in the request of a member (an admin who opens the number's health), who did not pause it. So a
-- pause with a reason has no person, except awaiting_template: somebody created that campaign.
-- Not caught: a statement_timeout or a cancel of the statement itself.
--
-- Rollback: DROP TRIGGER broadcast_state_event_insert ON broadcasts; DROP TRIGGER broadcast_state_event_update ON broadcasts; the
-- function and the table can stay. If this fails, nothing is applied:
-- prisma migrate resolve --rolled-back 20270411070200_broadcast_state_events_trigger, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION record_broadcast_state() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, pg_temp SET lock_timeout = '50ms' AS $$
BEGIN
  INSERT INTO broadcast_state_events(account_id, broadcast_id, state, reason, user_id)
    VALUES (NEW.account_id, NEW.id, NEW.status, CASE WHEN NEW.status = 'paused' THEN left(NEW.pause_reason, 200) END,
      CASE WHEN NEW.status = 'paused' AND NEW.pause_reason <> 'awaiting_template' THEN NULL
        WHEN current_setting('app.user_id', true) ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN current_setting('app.user_id', true)::uuid END);
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE LOG 'record_broadcast_state: not written (%)', SQLSTATE;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION record_broadcast_state() FROM PUBLIC;

CREATE TRIGGER broadcast_state_event_insert AFTER INSERT ON broadcasts -- additive-exception: AFTER ROW trigger, brief lock (lock_timeout 5s); the WHEN lets only campaigns created paused in and it never raises
  FOR EACH ROW WHEN (NEW.status = 'paused') EXECUTE FUNCTION record_broadcast_state();
CREATE TRIGGER broadcast_state_event_update AFTER UPDATE OF status ON broadcasts -- additive-exception: AFTER ROW trigger, brief lock (lock_timeout 5s); the WHEN keeps counters and unchanged statuses out and it never raises
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND (NEW.status IN ('paused', 'cancelled') OR OLD.status = 'paused'))
  EXECUTE FUNCTION record_broadcast_state();

COMMIT;
