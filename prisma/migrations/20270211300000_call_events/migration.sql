BEGIN;
SET LOCAL lock_timeout = '5s';

-- v2.0-g: WhatsApp call events on the domain event feed (src/lib/events/types.ts, CALL_EVENT_TYPES).
--
-- Every path that changes a call (webhook, member actions, sweep, calling the customer) writes the same three tables,
-- so the events are recorded here, in that write's own transaction, and not at each call site. They only feed outbound
-- webhooks: the dispatch job never starts a rule or a flow for them, and sends nothing while calling is off.
--
-- Data holds ids, codes and times. Never a phone number, a name, Meta's call id, SDP, a recording key or a link.

-- ---------------------------------------------------------------- calls
CREATE FUNCTION domain_events_whatsapp_calls() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE v_type text;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status THEN RETURN NULL; END IF;
  v_type := CASE
    WHEN NEW.status IN ('ringing', 'dialing') AND TG_OP = 'INSERT' THEN 'call.ringing'
    WHEN NEW.status = 'accepted' THEN 'call.answered'
    WHEN NEW.status = 'missed' THEN 'call.missed'
    WHEN NEW.status IN ('completed', 'rejected', 'failed', 'unknown') THEN 'call.ended'
  END;
  IF v_type IS NULL THEN RETURN NULL; END IF;
  -- Each of the four is recorded once per call: one closed as 'unknown' and settled later has ended once.
  PERFORM emit_domain_event(NEW.account_id, v_type, 'call', NEW.id, NEW.contact_id,
    jsonb_build_object('call_id', NEW.id, 'direction', NEW.direction, 'status', NEW.status,
      'number_id', NEW.whatsapp_config_id, 'conversation_id', NEW.conversation_id, 'answered_by_user_id', NEW.answered_by,
      'started_at', NEW.started_at, 'answered_at', NEW.accepted_at, 'ended_at', NEW.ended_at,
      'duration_seconds', NEW.duration_seconds),
    'call:' || NEW.id || ':' || split_part(v_type, '.', 2));
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION domain_events_whatsapp_calls() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION domain_events_whatsapp_calls() TO bodhinox_app,bodhinox_worker;
CREATE TRIGGER whatsapp_calls_domain_events AFTER INSERT OR UPDATE OF status ON whatsapp_calls
  FOR EACH ROW EXECUTE FUNCTION domain_events_whatsapp_calls(); -- additive-exception: event-feed trigger (brief lock, bounded by lock_timeout); writes an event and a job, never blocks or rewrites rows

-- ---------------------------------------------------------------- call permissions
CREATE FUNCTION domain_events_call_permissions() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- The empty row a first request locks.
    IF NEW.status = 'none' THEN RETURN NULL; END IF;
  ELSIF OLD.status IS NOT DISTINCT FROM NEW.status AND OLD.is_permanent IS NOT DISTINCT FROM NEW.is_permanent
    AND OLD.expires_at IS NOT DISTINCT FROM NEW.expires_at THEN
    RETURN NULL;
  END IF;
  -- No dedupe key: a permission can be asked for, given and declined again, and each change is its own event.
  PERFORM emit_domain_event(NEW.account_id, 'call.permission_updated', 'call_permission', NEW.id, NEW.contact_id,
    jsonb_build_object('permission_id', NEW.id, 'number_id', NEW.whatsapp_config_id, 'status', NEW.status,
      'is_permanent', NEW.is_permanent, 'expires_at', NEW.expires_at, 'source', NEW.response_source),
    NULL);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION domain_events_call_permissions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION domain_events_call_permissions() TO bodhinox_app,bodhinox_worker;
CREATE TRIGGER whatsapp_call_permissions_domain_events AFTER INSERT OR UPDATE OF status, is_permanent, expires_at ON whatsapp_call_permissions
  FOR EACH ROW EXECUTE FUNCTION domain_events_call_permissions(); -- additive-exception: event-feed trigger (brief lock, bounded by lock_timeout); writes an event and a job, never blocks or rewrites rows

-- ---------------------------------------------------------------- call recordings
CREATE FUNCTION domain_events_call_recordings() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE v_contact uuid;
BEGIN
  SELECT c.contact_id INTO v_contact FROM whatsapp_calls c WHERE c.account_id = NEW.account_id AND c.id = NEW.call_id;
  PERFORM emit_domain_event(NEW.account_id, 'call.recording_ready', 'call', NEW.call_id, v_contact,
    jsonb_build_object('call_id', NEW.call_id, 'recording_id', NEW.id, 'duration_seconds', NEW.duration_seconds, 'partial', NEW.partial),
    'call-recording:' || NEW.id || ':ready');
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION domain_events_call_recordings() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION domain_events_call_recordings() TO bodhinox_app,bodhinox_worker;
CREATE TRIGGER whatsapp_call_recordings_domain_events AFTER UPDATE OF status ON whatsapp_call_recordings
  FOR EACH ROW WHEN (NEW.status = 'ready' AND OLD.status IS DISTINCT FROM 'ready' AND NEW.call_id IS NOT NULL)
  EXECUTE FUNCTION domain_events_call_recordings(); -- additive-exception: event-feed trigger (brief lock, bounded by lock_timeout); writes an event and a job, never blocks or rewrites rows

-- ---------------------------------------------------------------- requests asked through the public API
-- Superset of 20270209300000's inline check, validated by 20270211300100.
ALTER TABLE whatsapp_call_permission_events DROP CONSTRAINT whatsapp_call_permission_events_source_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE whatsapp_call_permission_events ADD CONSTRAINT whatsapp_call_permission_events_source_check
  CHECK (source IN ('agent', 'auto_missed', 'user_action', 'automatic', 'api')) NOT VALID;
COMMIT;
