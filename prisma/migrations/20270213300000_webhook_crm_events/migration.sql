-- v1.2-c: contact.created, contact.updated, contact.tag_added, contact.tag_removed, conversation.assigned,
-- conversation.closed and deal.created for outbound webhooks (WEBHOOK_CRM_EVENTS_ENABLED, off by default).
-- Contacts, tags, chats and deals are written from many places, so the events are taken where they all meet: AFTER
-- ROW triggers that queue one webhooks.record_event job (ids only) in the transaction of the change, and only when the
-- workspace has an active endpoint subscribed to that event. Nobody can subscribe while the switch is off, so every
-- other workspace pays one lookup in webhook_endpoints. The worker builds the payload and delivers once.
--
-- app.bulk_action = 'on' (imports, bulk actions, merges, campaign contact uploads) queues nothing.
-- SECURITY INVOKER: the job insert passes the caller's own jobs policy. Only the app and worker roles have policies on
-- both webhook_endpoints and jobs; any other role (auth, the owner inside a definer function or a cascade) queues
-- nothing, so a write there can never fail because of a webhook.
-- Rollback: drop the five triggers; the functions can stay.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- False only when a job with this key was already there; true when it queued one or had nothing to queue.
CREATE FUNCTION queue_webhook_event(p_account uuid, p_event text, p_payload jsonb, p_key text, p_run_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('bodhinox_app', 'bodhinox_worker') THEN RETURN true; END IF;
  IF current_setting('app.bulk_action', true) = 'on' THEN RETURN true; END IF;
  IF NOT EXISTS (SELECT 1 FROM webhook_endpoints e
      WHERE e.account_id = p_account AND e.is_active AND e.events @> ARRAY[p_event]) THEN
    RETURN true;
  END IF;
  INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts)
  VALUES ('webhooks.record_event', p_account, p_payload || jsonb_build_object('event', p_event, 'key', p_key),
    'webhook-event:' || p_key, COALESCE(p_run_at, now()), 5)
  ON CONFLICT (dedupe_key) DO NOTHING;
  RETURN FOUND;
END $$;

CREATE FUNCTION webhook_events_contacts() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp AS $$
DECLARE v_bucket bigint;
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM queue_webhook_event(NEW.account_id, 'contact.created', jsonb_build_object('contactId', NEW.id::text),
      'contact.created:' || NEW.id::text, NULL);
    RETURN NEW;
  END IF;
  -- Created in this same transaction: its contact.created payload is built later and already carries the change.
  IF NEW.created_at = now() THEN RETURN NEW; END IF;
  -- One event per contact per 10 seconds, sent when the window ends with the contact as it is then.
  v_bucket := floor(extract(epoch FROM clock_timestamp()) / 10)::bigint;
  -- A second change in the window also queues the next window: this transaction may commit after the first job has run,
  -- and the last change must always reach the receiver.
  IF NOT queue_webhook_event(NEW.account_id, 'contact.updated', jsonb_build_object('contactId', NEW.id::text),
    'contact.updated:' || NEW.id::text || ':' || v_bucket::text, to_timestamp((v_bucket + 1) * 10)) THEN
    PERFORM queue_webhook_event(NEW.account_id, 'contact.updated', jsonb_build_object('contactId', NEW.id::text),
      'contact.updated:' || NEW.id::text || ':' || (v_bucket + 1)::text, to_timestamp((v_bucket + 2) * 10));
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION webhook_events_contact_tags() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM queue_webhook_event(NEW.account_id, 'contact.tag_added',
      jsonb_build_object('contactId', NEW.contact_id::text, 'tagId', NEW.tag_id::text), 'contact.tag_added:' || NEW.id::text, NULL);
    RETURN NULL;
  END IF;
  -- Deleting a whole contact or a whole tag is not a tag removal.
  IF NOT EXISTS (SELECT 1 FROM contacts c WHERE c.account_id = OLD.account_id AND c.id = OLD.contact_id)
    OR NOT EXISTS (SELECT 1 FROM tags t WHERE t.account_id = OLD.account_id AND t.id = OLD.tag_id) THEN
    RETURN NULL;
  END IF;
  PERFORM queue_webhook_event(OLD.account_id, 'contact.tag_removed',
    jsonb_build_object('contactId', OLD.contact_id::text, 'tagId', OLD.tag_id::text), 'contact.tag_removed:' || OLD.id::text, NULL);
  RETURN NULL;
END $$;

CREATE FUNCTION webhook_events_conversations() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.assigned_agent_id IS NOT NULL
    AND (TG_OP = 'INSERT' OR NEW.assigned_agent_id IS DISTINCT FROM OLD.assigned_agent_id) THEN
    PERFORM queue_webhook_event(NEW.account_id, 'conversation.assigned',
      jsonb_build_object('conversationId', NEW.id::text, 'contactId', NEW.contact_id::text, 'agentId', NEW.assigned_agent_id::text),
      'conversation.assigned:' || NEW.id::text || ':' || gen_random_uuid()::text, NULL);
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.status = 'closed' AND OLD.status IS DISTINCT FROM 'closed' THEN
    PERFORM queue_webhook_event(NEW.account_id, 'conversation.closed',
      jsonb_build_object('conversationId', NEW.id::text, 'contactId', NEW.contact_id::text),
      'conversation.closed:' || NEW.id::text || ':' || gen_random_uuid()::text, NULL);
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION webhook_events_deals() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM queue_webhook_event(NEW.account_id, 'deal.created',
    jsonb_build_object('dealId', NEW.id::text, 'contactId', NEW.contact_id::text), 'deal.created:' || NEW.id::text, NULL);
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION queue_webhook_event(uuid, text, jsonb, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION webhook_events_contacts() FROM PUBLIC;
REVOKE ALL ON FUNCTION webhook_events_contact_tags() FROM PUBLIC;
REVOKE ALL ON FUNCTION webhook_events_conversations() FROM PUBLIC;
REVOKE ALL ON FUNCTION webhook_events_deals() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION queue_webhook_event(uuid, text, jsonb, text, timestamptz) TO bodhinox_app, bodhinox_auth, bodhinox_worker;
GRANT EXECUTE ON FUNCTION webhook_events_contacts() TO bodhinox_app, bodhinox_auth, bodhinox_worker;
GRANT EXECUTE ON FUNCTION webhook_events_contact_tags() TO bodhinox_app, bodhinox_auth, bodhinox_worker;
GRANT EXECUTE ON FUNCTION webhook_events_conversations() TO bodhinox_app, bodhinox_auth, bodhinox_worker;
GRANT EXECUTE ON FUNCTION webhook_events_deals() TO bodhinox_app, bodhinox_auth, bodhinox_worker;

CREATE TRIGGER contacts_webhook_events_insert AFTER INSERT ON contacts -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); queues a job only for workspaces with an endpoint subscribed to the event
  FOR EACH ROW EXECUTE FUNCTION webhook_events_contacts();
CREATE TRIGGER contacts_webhook_events_update AFTER UPDATE OF phone, name, email, company ON contacts -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); queues a job only for workspaces with an endpoint subscribed to the event
  FOR EACH ROW WHEN (OLD.phone IS DISTINCT FROM NEW.phone OR OLD.name IS DISTINCT FROM NEW.name
    OR OLD.email IS DISTINCT FROM NEW.email OR OLD.company IS DISTINCT FROM NEW.company)
  EXECUTE FUNCTION webhook_events_contacts();
CREATE TRIGGER contact_tags_webhook_events AFTER INSERT OR DELETE ON contact_tags -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); queues a job only for workspaces with an endpoint subscribed to the event
  FOR EACH ROW EXECUTE FUNCTION webhook_events_contact_tags();
-- lifecycle_state: resolving (idle auto-resolve) sets only that column, and sync_conversation_lifecycle then closes the chat.
CREATE TRIGGER conversations_webhook_events AFTER INSERT OR UPDATE OF assigned_agent_id, status, lifecycle_state ON conversations -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); queues a job only for workspaces with an endpoint subscribed to the event
  FOR EACH ROW EXECUTE FUNCTION webhook_events_conversations();
CREATE TRIGGER deals_webhook_events AFTER INSERT ON deals -- additive-exception: AFTER ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s); queues a job only for workspaces with an endpoint subscribed to the event
  FOR EACH ROW EXECUTE FUNCTION webhook_events_deals();

COMMIT;
