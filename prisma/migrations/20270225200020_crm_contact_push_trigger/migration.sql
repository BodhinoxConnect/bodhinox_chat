-- v2.1-d: a new contact with a phone number queues one crm.sync job (ids only) per connected CRM that takes new contacts. Contacts are
-- made in many places, so the job is queued where they all meet. A workspace without a connection pays one lookup in an (almost) empty table.
--
-- It must never make a contact write fail or wait: it calls nobody, its job key holds the new contact's own id (so no other transaction can
-- hold it), and any error is caught and only its SQLSTATE is logged. The contact is then simply not sent.
-- app.bulk_action = 'on' (imports, bulk actions, merges, campaign contact uploads) queues nothing.
-- SECURITY INVOKER: only the app and worker roles have policies on both crm_connections and jobs; any other role queues nothing.
-- The job runs a minute later, so the name and email that often follow the first message are there.
-- Rollback: drop the trigger; the function can stay.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION queue_crm_contact_push() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('bodhinox_app', 'bodhinox_worker') THEN RETURN NULL; END IF;
  IF current_setting('app.bulk_action', true) = 'on' THEN RETURN NULL; END IF;
  IF COALESCE(NEW.phone_normalized, '') = '' THEN RETURN NULL; END IF;
  BEGIN
    INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, run_at, max_attempts)
    SELECT 'crm.sync', NEW.account_id,
      jsonb_build_object('connectionId', c.id::text, 'kind', 'contact_push', 'subjectId', NEW.id::text),
      'crm:' || c.id::text || ':contact_push:' || NEW.id::text, 'crm:' || c.id::text, now() + interval '60 seconds', 5
    FROM crm_connections c WHERE c.account_id = NEW.account_id AND c.status = 'active' AND c.push_new_contacts
    ON CONFLICT (dedupe_key) DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    RAISE LOG 'queue_crm_contact_push: not queued (%)', SQLSTATE;
  END;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION queue_crm_contact_push() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION queue_crm_contact_push() TO bodhinox_app, bodhinox_auth, bodhinox_worker;

CREATE TRIGGER contacts_crm_push AFTER INSERT ON contacts -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); queues a job only for workspaces with a connected CRM and never raises
  FOR EACH ROW EXECUTE FUNCTION queue_crm_contact_push();

COMMIT;
