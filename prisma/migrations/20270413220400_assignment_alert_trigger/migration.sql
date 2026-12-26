-- A03 (236): email and push for "a chat was assigned to you". Chats are assigned from many places, so the event is taken where
-- they all meet, like on_conversation_assigned (the in-app alert, unchanged) and on_conversation_assigned_flow_event.
-- It queues one inbox.assignment_alert job, due 30 seconds later, in the same transaction, and only when the new assignee
-- turned on email or push for conversation_assigned. Nobody can while INBOX_TEAM_TOOLS_ENABLED is off, and the job checks the
-- switch again; every other assignment pays one lookup by primary key. Ids and a time only in the payload.
--
-- Nothing is queued for a chat a member takes for themselves, nor for a bulk action (app.bulk_action), which queues its own
-- single job. On the worker app.user_id is the number's owner, not a person who acted, so there the assignment always counts.
-- An error is a warning with its code: it never undoes the assignment, or the customer's message it came with.
--
-- SECURITY INVOKER: the lookup and the insert pass the caller's own policies. CREATE TRIGGER takes a brief SHARE ROW EXCLUSIVE
-- lock on conversations.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413220400_assignment_alert_trigger, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION queue_assignment_alert() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp AS $$
DECLARE assigned_at text;
BEGIN
  IF NEW.assigned_agent_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.assigned_agent_id IS NOT DISTINCT FROM OLD.assigned_agent_id THEN RETURN NEW; END IF;
  IF current_user NOT IN ('bodhinox_app', 'bodhinox_worker') THEN RETURN NEW; END IF;
  IF current_setting('app.bulk_action', true) = 'on' THEN RETURN NEW; END IF;
  BEGIN
    IF current_user = 'bodhinox_app' AND NEW.assigned_agent_id = app_user_id() THEN RETURN NEW; END IF;
    IF NOT EXISTS (SELECT 1 FROM notification_preferences p WHERE p.account_id = NEW.account_id AND p.user_id = NEW.assigned_agent_id
        AND p.event = 'conversation_assigned' AND (p.email OR p.push)) THEN
      RETURN NEW;
    END IF;
    -- The time of this assignment in conversation_handling_events, by which the job sees a later one.
    assigned_at := to_jsonb(now()) #>> '{}';
    INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts)
    VALUES ('inbox.assignment_alert', NEW.account_id,
      jsonb_build_object('agentId', NEW.assigned_agent_id::text, 'conversationIds', jsonb_build_array(NEW.id::text), 'at', assigned_at),
      'assignment-alert:' || NEW.id::text || ':' || NEW.assigned_agent_id::text || ':' || assigned_at,
      clock_timestamp() + interval '30 seconds', 5)
    ON CONFLICT (dedupe_key) DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'assignment alert not queued: %', SQLSTATE;
  END;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION queue_assignment_alert() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION queue_assignment_alert() TO bodhinox_app, bodhinox_worker;
CREATE TRIGGER on_conversation_assigned_alert AFTER INSERT OR UPDATE OF assigned_agent_id ON conversations -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); queues a job only for a member who turned the alert on
  FOR EACH ROW EXECUTE FUNCTION queue_assignment_alert();

COMMIT;
