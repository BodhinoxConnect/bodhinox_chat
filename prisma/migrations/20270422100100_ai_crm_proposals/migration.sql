-- v3.4-e: a new value for one CRM field that a customer said in a chat. Staff accept or dismiss it; only then (or for a field the owner marked)
-- the crm.sync job writes it. new_value, old_value and reason (the customer's own words) are customer content: forced RLS, inserted by the
-- worker only, never in a job, a log or the event feed (deliberately no domain_outbox trigger and no realtime publication).
-- The app role reads it as an agent or above (src/lib/ai/crm-proposal-decisions.ts shows a row only to a member who may see its chat) and may
-- only decide a waiting one, as itself; one queued more than an hour ago has lost its job and may be decided again.
-- external_id is the CRM record the value was read from: when the contact is linked to another record by then, nothing is written.
-- The keys to contacts, conversations and messages are in 20270422100110, 20270422100120 and 20270422100130.
-- Additive: a new, empty table. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270422100100_ai_crm_proposals.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE ai_crm_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  -- The customer message it was read from. Null for an undo, and once that message is deleted.
  message_id uuid,
  external_id text NOT NULL CHECK (char_length(external_id) BETWEEN 1 AND 255),
  field text NOT NULL CHECK (char_length(field) BETWEEN 1 AND 100),
  field_type text NOT NULL CHECK (field_type IN ('text', 'number', 'choice', 'date')),
  new_value text CHECK (char_length(new_value) BETWEEN 1 AND 500),
  old_value text CHECK (char_length(old_value) BETWEEN 1 AND 500),
  reason text CHECK (char_length(reason) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'waiting'
    CHECK (status IN ('waiting', 'dismissed', 'expired', 'queued', 'applied', 'changed_meanwhile', 'failed', 'unknown')),
  -- Why it was not written, a short fixed word (the codes of crm_sync_log).
  code text CHECK (code ~ '^[a-z_]{1,40}$'),
  auto boolean NOT NULL DEFAULT false,
  -- The CRM found this record, and no other, under the number the chat comes from.
  record_proven boolean NOT NULL DEFAULT false,
  -- The applied proposal this one takes back (no key: that one may be deleted first).
  undo_of uuid,
  -- The member who decided (audit only, no key: it stays when the member leaves). Null for "apply without asking".
  decided_by uuid,
  decided_at timestamptz,
  applied_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  CONSTRAINT ai_crm_proposals_connection_fkey FOREIGN KEY (account_id, connection_id)
    REFERENCES crm_connections(account_id, id) ON DELETE CASCADE,
  CONSTRAINT ai_crm_proposals_waiting_check CHECK (status <> 'waiting' OR (decided_at IS NULL AND decided_by IS NULL)),
  CONSTRAINT ai_crm_proposals_value_check CHECK (new_value IS NOT NULL OR status IN ('dismissed', 'expired', 'changed_meanwhile', 'failed')),
  CONSTRAINT ai_crm_proposals_applied_check CHECK ((status = 'applied') = (applied_at IS NOT NULL))
);
-- One open proposal per field and chat.
CREATE UNIQUE INDEX ai_crm_proposals_one_open ON ai_crm_proposals (account_id, conversation_id, connection_id, field)
  WHERE status IN ('waiting', 'queued', 'unknown');
CREATE INDEX ai_crm_proposals_conversation_idx ON ai_crm_proposals (account_id, conversation_id, created_at DESC);
CREATE INDEX ai_crm_proposals_contact_idx ON ai_crm_proposals (account_id, contact_id);
CREATE INDEX ai_crm_proposals_connection_idx ON ai_crm_proposals (account_id, connection_id);
CREATE INDEX ai_crm_proposals_message_idx ON ai_crm_proposals (account_id, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX ai_crm_proposals_auto_idx ON ai_crm_proposals (account_id, decided_at) WHERE auto;
CREATE INDEX ai_crm_proposals_created_idx ON ai_crm_proposals (created_at);

ALTER TABLE ai_crm_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_crm_proposals FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ai_crm_proposals FROM PUBLIC;
CREATE POLICY agent_read ON ai_crm_proposals FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY agent_decide ON ai_crm_proposals FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('agent')
    AND (status = 'waiting' OR (status = 'queued' AND updated_at < now() - interval '1 hour')))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('agent') AND decided_by = app_user_id() AND status IN ('dismissed', 'queued'));
CREATE POLICY worker_all ON ai_crm_proposals FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- crm_accounts_with_ai_retention_due() reads this table under FORCE ROW LEVEL SECURITY as its owner (as on ai_reply_events).
CREATE POLICY ai_retention_owner ON ai_crm_proposals FOR SELECT TO CURRENT_USER USING (true);
GRANT SELECT, UPDATE (status, code, decided_by, decided_at, updated_at) ON ai_crm_proposals TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_crm_proposals TO bodhinox_worker;

-- A contact merge (crm_merge_contacts) moves every row that points at the folded chat onto the kept one with one plain UPDATE. Where both
-- chats have an open proposal for the field, one goes: the kept chat's stays, unless it only waits and the other one is being written.
CREATE FUNCTION ai_crm_proposals_merge_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.status IN ('queued', 'unknown') THEN
    UPDATE ai_crm_proposals SET status = 'dismissed', decided_at = now(), updated_at = now()
      WHERE account_id = NEW.account_id AND conversation_id = NEW.conversation_id AND connection_id = NEW.connection_id AND field = NEW.field
        AND status = 'waiting';
  END IF;
  IF EXISTS (SELECT 1 FROM ai_crm_proposals WHERE account_id = NEW.account_id AND conversation_id = NEW.conversation_id
      AND connection_id = NEW.connection_id AND field = NEW.field AND status IN ('waiting', 'queued', 'unknown')) THEN
    RETURN NULL; -- it leaves with the folded chat (FK cascade)
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ai_crm_proposals_merge_guard() FROM PUBLIC;
CREATE TRIGGER ai_crm_proposals_merge_guard BEFORE UPDATE OF conversation_id ON ai_crm_proposals
  FOR EACH ROW WHEN (NEW.conversation_id IS DISTINCT FROM OLD.conversation_id AND NEW.status IN ('waiting', 'queued', 'unknown'))
  EXECUTE FUNCTION ai_crm_proposals_merge_guard();

-- The message is gone (deleted by the customer, by a member or by retention; the foreign key or the code sets message_id to null): the
-- customer's words go, a waiting proposal is dismissed and nothing of it is kept. What is written, or being written, keeps its two values,
-- so that it can still be settled or put back.
CREATE FUNCTION ai_crm_proposals_message_gone() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  NEW.reason := NULL;
  NEW.updated_at := now();
  IF NEW.status = 'waiting' THEN
    NEW.status := 'dismissed';
    NEW.decided_at := now();
  END IF;
  IF NEW.status NOT IN ('queued', 'unknown', 'applied') THEN
    NEW.new_value := NULL;
    NEW.old_value := NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ai_crm_proposals_message_gone() FROM PUBLIC;
CREATE TRIGGER ai_crm_proposals_message_gone BEFORE UPDATE OF message_id ON ai_crm_proposals
  FOR EACH ROW WHEN (OLD.message_id IS NOT NULL AND NEW.message_id IS NULL)
  EXECUTE FUNCTION ai_crm_proposals_message_gone();

-- The definition of 20261115090000_ai_reply_events with one more part. CREATE OR REPLACE keeps the owner; the grants are repeated.
CREATE OR REPLACE FUNCTION crm_accounts_with_ai_retention_due() RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT DISTINCT due.account_id FROM (
    SELECT s.account_id FROM ai_suggestions s
      WHERE s.created_at < now() - interval '30 days'
        AND (s.created_at < now() - interval '180 days' OR s.output <> '{}'::jsonb OR s.citations <> '[]'::jsonb)
    UNION ALL
    SELECT a.account_id FROM ai_assessments a WHERE a.created_at < now() - interval '180 days'
    UNION ALL
    SELECT a.account_id FROM ai_assessments a
      WHERE a.superseded_at IS NOT NULL AND a.superseded_at < now() - interval '30 days'
    UNION ALL
    SELECT r.account_id FROM ai_insight_runs r WHERE r.created_at < now() - interval '90 days'
    UNION ALL
    SELECT u.account_id FROM ai_usage_log u WHERE u.created_at < now() - interval '400 days'
    UNION ALL
    SELECT e.account_id FROM ai_reply_events e WHERE e.created_at < now() - interval '90 days'
    UNION ALL
    SELECT p.account_id FROM ai_crm_proposals p WHERE p.created_at < now() - interval '14 days'
      AND (p.status = 'waiting' OR (p.status = 'queued' AND p.updated_at < now() - interval '14 days') OR (p.created_at < now() - interval '90 days' AND p.status NOT IN ('queued', 'unknown')))
  ) due
  LIMIT 1000
$$;
REVOKE ALL ON FUNCTION crm_accounts_with_ai_retention_due() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_accounts_with_ai_retention_due() TO bodhinox_worker;

COMMIT;
