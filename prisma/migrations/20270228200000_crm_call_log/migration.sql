-- v2.1-j: a WhatsApp call that first reaches an end state queues one crm.sync call_log job per connected CRM that logs calls.
--
-- Calls end in many places (the webhook state machine, call actions, outbound calls and the sweep); every one of them writes
-- whatsapp_calls.status, so an AFTER row trigger sees each in the writer's own transaction, like whatsapp_calls_domain_events.
-- UPDATE OF status is safe: no BEFORE trigger rewrites whatsapp_calls.status.
-- Ids only in payloads: the job carries the connection, the kind and subjectId (the call). Only the first end state queues:
-- unknown -> completed later queues nothing more, and the job key keeps it to one per call per connection anyway.
-- Only contacts already linked to a record of that CRM are queued.
-- It never raises: any error is caught and only its SQLSTATE is logged; the call then is not logged in the CRM.
-- The job runs 2 minutes later, so a call closed as 'unknown' can settle and a recording can finish.
-- SECURITY INVOKER: only the app and worker roles have policies on both crm_connections and jobs; any other role queues nothing.
-- The app role may now switch log_calls and call_recording_links; the existing admin_update policy asks for an admin.
-- Rollback: drop the trigger (the function and the grant can stay; with the trigger gone nothing is queued).
BEGIN;
SET LOCAL lock_timeout = '5s';

GRANT UPDATE (log_calls, call_recording_links) ON crm_connections TO bodhinox_app;

CREATE FUNCTION queue_crm_call_log() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('bodhinox_app', 'bodhinox_worker') THEN RETURN NULL; END IF;
  IF NEW.status NOT IN ('completed', 'missed', 'rejected', 'failed', 'unknown') OR NEW.contact_id IS NULL THEN RETURN NULL; END IF;
  -- The first end only: unknown -> completed does not queue again.
  IF TG_OP = 'UPDATE' AND OLD.status IN ('completed', 'missed', 'rejected', 'failed', 'unknown') THEN RETURN NULL; END IF;
  BEGIN
    INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, run_at, max_attempts)
    SELECT 'crm.sync', NEW.account_id,
      jsonb_build_object('connectionId', c.id::text, 'kind', 'call_log', 'subjectId', NEW.id::text),
      'crm:' || c.id::text || ':call_log:' || NEW.id::text, 'crm:' || c.id::text, now() + interval '2 minutes', 5
    FROM crm_connections c
    WHERE c.account_id = NEW.account_id AND c.status = 'active' AND c.log_calls
      AND EXISTS (SELECT 1 FROM crm_record_links l WHERE l.account_id = c.account_id AND l.connection_id = c.id AND l.contact_id = NEW.contact_id)
    ON CONFLICT (dedupe_key) DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    RAISE LOG 'queue_crm_call_log: not queued (%)', SQLSTATE;
  END;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION queue_crm_call_log() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION queue_crm_call_log() TO bodhinox_app, bodhinox_auth, bodhinox_worker;

CREATE TRIGGER whatsapp_calls_crm_call_log AFTER INSERT OR UPDATE OF status ON whatsapp_calls -- additive-exception: AFTER ROW trigger, brief lock bounded by lock_timeout; queues a job only for workspaces with a CRM that logs calls and never raises
  FOR EACH ROW EXECUTE FUNCTION queue_crm_call_log();

COMMIT;
