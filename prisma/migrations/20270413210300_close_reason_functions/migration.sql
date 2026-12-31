-- A04 (229): both functions as in 20261119000000_conversation_handling_log, with the closing reason added. Their triggers
-- stay as they are, so no table is locked.
--   log_conversation_handling      copies the reason into the 'resolved' row of the history.
--   set_conversation_resolved_by   keeps the reason given while the chat is being closed, clears it when the chat is open, and
--                                  ignores a later write to a closed chat, exactly as for resolved_by.
-- Without a reason (the switch is off) both do what they did.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413210300_close_reason_functions, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION log_conversation_handling() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, pg_temp AS $$
DECLARE actor uuid := app_user_id();
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.assigned_agent_id IS NOT NULL THEN
      INSERT INTO conversation_handling_events(account_id, conversation_id, kind, to_user_id, actor_user_id)
      VALUES (NEW.account_id, NEW.id, 'assigned', NEW.assigned_agent_id, actor);
    END IF;
    RETURN NULL;
  END IF;
  IF NEW.assigned_agent_id IS DISTINCT FROM OLD.assigned_agent_id THEN
    INSERT INTO conversation_handling_events(account_id, conversation_id, kind, from_user_id, to_user_id, actor_user_id)
    VALUES (NEW.account_id, NEW.id, CASE WHEN NEW.assigned_agent_id IS NULL THEN 'unassigned' ELSE 'assigned' END,
      OLD.assigned_agent_id, NEW.assigned_agent_id, actor);
  END IF;
  IF NEW.resolved_at IS NOT NULL AND OLD.resolved_at IS NULL THEN
    INSERT INTO conversation_handling_events(account_id, conversation_id, kind, to_user_id, actor_user_id, close_reason_id)
    VALUES (NEW.account_id, NEW.id, 'resolved', NEW.assigned_agent_id, actor, NEW.close_reason_id);
  ELSIF NEW.resolved_at IS NULL AND OLD.resolved_at IS NOT NULL THEN
    INSERT INTO conversation_handling_events(account_id, conversation_id, kind, to_user_id, actor_user_id)
    VALUES (NEW.account_id, NEW.id, 'reopened', NEW.assigned_agent_id, actor);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION log_conversation_handling() FROM PUBLIC;

CREATE OR REPLACE FUNCTION set_conversation_resolved_by() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  IF NEW.resolved_at IS NOT NULL AND OLD.resolved_at IS NULL THEN
    NEW.resolved_by := app_user_id();
  ELSIF NEW.resolved_at IS NULL THEN
    NEW.resolved_by := NULL;
    NEW.close_reason_id := NULL;
  ELSE
    NEW.resolved_by := OLD.resolved_by;
    NEW.close_reason_id := OLD.close_reason_id;
  END IF;
  RETURN NEW;
END $$;
COMMIT;
