-- left-b: a changed name, phone, email, company or city of a contact queues one crm.sync contact_update job (ids only) for every connected
-- CRM that takes later changes and already has this contact linked. push_contact_changes is off for every connection until an admin turns
-- it on, so every other workspace pays one lookup in crm_connections per change.
--
-- One job per contact and connection in 10 seconds, run when the window ends with the contact as it is then. A second change in the window
-- also queues the next window (as contact.updated does in 20270213300000): this transaction may commit after the first job has run, and
-- the last change must always arrive.
-- It must never make a contact write fail: any error is caught and only its SQLSTATE is logged.
-- app.bulk_action = 'on' (imports, bulk actions, merges, campaign contact uploads) queues nothing.
-- SECURITY INVOKER: only the app and worker roles have policies on crm_connections, crm_record_links and jobs; any other role queues nothing.
-- Rollback: DROP TRIGGER contacts_crm_update ON contacts; the function can stay.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION queue_crm_contact_update() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
  v_bucket bigint;
  v_connection uuid;
BEGIN
  IF current_user NOT IN ('bodhinox_app', 'bodhinox_worker') THEN RETURN NULL; END IF;
  IF current_setting('app.bulk_action', true) = 'on' THEN RETURN NULL; END IF;
  -- Created in this same transaction: it cannot be linked yet.
  IF NEW.created_at = now() THEN RETURN NULL; END IF;
  BEGIN
    v_bucket := floor(extract(epoch FROM clock_timestamp()) / 10)::bigint;
    FOR v_connection IN SELECT c.id FROM crm_connections c
      WHERE c.account_id = NEW.account_id AND c.status = 'active' AND c.push_contact_changes
        AND EXISTS (SELECT 1 FROM crm_record_links l WHERE l.account_id = c.account_id AND l.connection_id = c.id AND l.contact_id = NEW.id)
    LOOP
      FOR v_next IN 0..1 LOOP
        INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, run_at, max_attempts)
        VALUES ('crm.sync', NEW.account_id,
          jsonb_build_object('connectionId', v_connection::text, 'kind', 'contact_update', 'subjectId', NEW.id::text),
          'crm:' || v_connection::text || ':contact_update:' || NEW.id::text || ':' || (v_bucket + v_next)::text,
          'crm:' || v_connection::text, to_timestamp((v_bucket + v_next + 1) * 10), 5)
        ON CONFLICT (dedupe_key) DO NOTHING;
        EXIT WHEN FOUND;
      END LOOP;
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    RAISE LOG 'queue_crm_contact_update: not queued (%)', SQLSTATE;
  END;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION queue_crm_contact_update() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION queue_crm_contact_update() TO bodhinox_app, bodhinox_auth, bodhinox_worker;

CREATE TRIGGER contacts_crm_update AFTER UPDATE OF phone, name, email, company, city ON contacts -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); queues a job only for a linked contact of a connection that takes later changes and never raises
  FOR EACH ROW WHEN (OLD.phone IS DISTINCT FROM NEW.phone OR OLD.name IS DISTINCT FROM NEW.name OR OLD.email IS DISTINCT FROM NEW.email
    OR OLD.company IS DISTINCT FROM NEW.company OR OLD.city IS DISTINCT FROM NEW.city)
  EXECUTE FUNCTION queue_crm_contact_update();

COMMIT;
