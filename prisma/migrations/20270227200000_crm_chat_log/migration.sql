-- v2.1-i: a resolved chat, and an AI hand-over summary, queue one crm.sync job (ids only) per connected CRM that logs them.
--
-- Chats are resolved in many places (the inbox, the API, auto-resolve, the worker) and resolved_at is set by a BEFORE trigger from
-- lifecycle_state; the AI hand-over writes through its own client. An AFTER UPDATE row trigger sees every one of them in the same
-- transaction. It deliberately has no "UPDATE OF resolved_at": a column-limited trigger does not fire when a BEFORE trigger changes the column.
--
-- Ids only in payloads: the job carries the connection, the kind and subjectId, the newest message of the chat at resolve or hand-over
-- time. Resolving again with no new message gives the same job key, so nothing more is queued.
-- It never raises and never waits on another transaction's job: any error is caught and only its SQLSTATE is logged; the note is then not sent.
-- Only contacts already linked to a record of that CRM are queued, and never a chat in Spam.
-- SECURITY INVOKER: only the app and worker roles have policies on both crm_connections and jobs; any other role queues nothing.
-- The app role may now switch log_chats and log_ai_summaries; the existing admin_update policy asks for an admin.
-- Rollback: drop the trigger (the function and the grant can stay; with the trigger gone nothing is queued).
BEGIN;
SET LOCAL lock_timeout = '5s';

GRANT UPDATE (log_chats, log_ai_summaries) ON crm_connections TO bodhinox_app;

CREATE FUNCTION queue_crm_chat_log() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
  v_last uuid;
BEGIN
  IF current_user NOT IN ('bodhinox_app', 'bodhinox_worker') THEN RETURN NULL; END IF;
  IF NEW.spam_at IS NOT NULL THEN RETURN NULL; END IF;
  BEGIN
    -- The cheap test first: most workspaces have no CRM that logs chats, and auto-resolve updates many rows in one statement.
    IF NOT EXISTS (SELECT 1 FROM crm_connections c WHERE c.account_id = NEW.account_id AND c.status = 'active'
                   AND (c.log_chats OR c.log_ai_summaries)) THEN RETURN NULL; END IF;
    -- A reply that was never delivered is not the subject: it is left out of the note.
    SELECT m.id INTO v_last FROM messages m
    WHERE m.account_id = NEW.account_id AND m.conversation_id = NEW.id AND m.content_type <> 'system' AND m.status <> 'failed'
    ORDER BY m.created_at DESC, m.arrival_sequence DESC LIMIT 1;
    IF v_last IS NULL THEN RETURN NULL; END IF;

    IF OLD.resolved_at IS NULL AND NEW.resolved_at IS NOT NULL THEN
      INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, run_at, max_attempts)
      SELECT 'crm.sync', NEW.account_id,
        jsonb_build_object('connectionId', c.id::text, 'kind', 'chat_log', 'subjectId', v_last::text),
        'crm:' || c.id::text || ':chat_log:' || v_last::text, 'crm:' || c.id::text, now(), 5
      FROM crm_connections c
      WHERE c.account_id = NEW.account_id AND c.status = 'active' AND c.log_chats
        AND EXISTS (SELECT 1 FROM crm_record_links l WHERE l.account_id = c.account_id AND l.connection_id = c.id AND l.contact_id = NEW.contact_id)
      ON CONFLICT (dedupe_key) DO NOTHING;
    END IF;

    IF NEW.ai_handoff_at IS NOT NULL AND NEW.ai_handoff_at IS DISTINCT FROM OLD.ai_handoff_at AND NEW.ai_handoff_summary IS NOT NULL THEN
      INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, run_at, max_attempts)
      SELECT 'crm.sync', NEW.account_id,
        jsonb_build_object('connectionId', c.id::text, 'kind', 'ai_summary', 'subjectId', v_last::text),
        'crm:' || c.id::text || ':ai_summary:' || v_last::text, 'crm:' || c.id::text, now(), 5
      FROM crm_connections c
      WHERE c.account_id = NEW.account_id AND c.status = 'active' AND c.log_ai_summaries
        AND EXISTS (SELECT 1 FROM crm_record_links l WHERE l.account_id = c.account_id AND l.connection_id = c.id AND l.contact_id = NEW.contact_id)
      ON CONFLICT (dedupe_key) DO NOTHING;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE LOG 'queue_crm_chat_log: not queued (%)', SQLSTATE;
  END;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION queue_crm_chat_log() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION queue_crm_chat_log() TO bodhinox_app, bodhinox_auth, bodhinox_worker;

CREATE TRIGGER conversations_crm_chat_log AFTER UPDATE ON conversations -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); queues a job only for workspaces with a CRM that logs chats and never raises
  FOR EACH ROW
  WHEN ((OLD.resolved_at IS NULL AND NEW.resolved_at IS NOT NULL) OR (NEW.ai_handoff_at IS NOT NULL AND NEW.ai_handoff_at IS DISTINCT FROM OLD.ai_handoff_at))
  EXECUTE FUNCTION queue_crm_chat_log();

COMMIT;
