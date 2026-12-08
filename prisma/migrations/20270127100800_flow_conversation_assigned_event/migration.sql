-- P3 row 10a: the conversation_assigned flow trigger. Conversations are assigned from many places (the
-- inbox through the data gateway, the public API, routing, rules and flows), so the event is taken where
-- they all meet: an AFTER trigger on conversations.assigned_agent_id, like on_conversation_assigned
-- (the notification). It queues one flow.contact_event job in the same transaction as the assignment
-- (queue before acknowledge), only when the workspace has a live flow whose published version starts
-- on conversation_assigned; every other workspace pays one indexed EXISTS. The job checks
-- AUTOMATION_RULES_INTO_FLOWS_ENABLED and the flow's filters; the start is throttled to once per 30 s per
-- contact and flow (flow_runs_event_start_key_idx), which also settles flows that assign in a loop.
-- A bulk inbox assignment sets app.bulk_action for its transaction and queues nothing (one click must
-- not start flows for hundreds of chats). Ids only in the payload.
--
-- SECURITY INVOKER: the job insert passes the caller's own jobs policy (tenant_id = app_account_id() for
-- the app role). CREATE TRIGGER takes a brief SHARE ROW EXCLUSIVE lock on conversations (lock_timeout 5s).
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION queue_flow_conversation_assigned() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp AS $$
DECLARE event_id uuid := gen_random_uuid();
BEGIN
  IF NEW.assigned_agent_id IS NULL OR NEW.contact_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.assigned_agent_id IS NOT DISTINCT FROM OLD.assigned_agent_id THEN RETURN NEW; END IF;
  IF current_setting('app.bulk_action', true) = 'on' THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM flows f JOIN flow_versions v ON v.account_id = f.account_id AND v.id = f.published_version_id
      WHERE f.account_id = NEW.account_id AND f.status = 'active' AND v.trigger_type = 'conversation_assigned') THEN
    RETURN NEW;
  END IF;
  INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
  VALUES ('flow.contact_event', NEW.account_id,
    jsonb_build_object('kind', 'conversation_assigned', 'contactId', NEW.contact_id::text, 'conversationId', NEW.id::text,
      'agentId', NEW.assigned_agent_id::text, 'eventId', event_id::text,
      'at', floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint),
    'flow-contact-event:' || NEW.contact_id::text || ':' || event_id::text || ':assigned', 5)
  ON CONFLICT (dedupe_key) DO NOTHING;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION queue_flow_conversation_assigned() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION queue_flow_conversation_assigned() TO bodhinox_app, bodhinox_auth, bodhinox_worker;
CREATE TRIGGER on_conversation_assigned_flow_event AFTER INSERT OR UPDATE OF assigned_agent_id ON conversations -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); queues a job only for workspaces with a live conversation_assigned flow
  FOR EACH ROW EXECUTE FUNCTION queue_flow_conversation_assigned();
