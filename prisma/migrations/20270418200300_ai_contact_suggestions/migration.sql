-- v3.4-b: a detail the AI heard in a recorded call that differs from what the contact already has. Staff press Use or Dismiss; the contact
-- itself is never changed by a waiting row. `value` is customer content: forced RLS, inserted by the worker only, never in a job, a log or
-- the event feed (deliberately no domain_outbox trigger and no realtime publication).
-- The app role reads it (src/lib/contacts/ai-suggestions.ts shows a row only to a member who may see its call) and may only decide a
-- waiting one, as itself. The keys to contacts and whatsapp_call_recordings are in 20270418200400 and 20270418200500.
-- One per call and field. No unique key on contact_id: crm_merge_contacts moves the rows with one plain UPDATE.
-- Additive: a new, empty table.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE ai_contact_suggestions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL,
  call_id uuid NOT NULL,
  recording_id uuid NOT NULL,
  field text NOT NULL CHECK (field IN ('name', 'email', 'company')
    OR field ~ '^custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  value text NOT NULL CHECK (char_length(value) BETWEEN 1 AND 255),
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'used', 'dismissed')),
  -- The member who decided (audit only, no key: it stays when the member leaves).
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  CONSTRAINT ai_contact_suggestions_one_per_field UNIQUE (account_id, recording_id, field),
  CONSTRAINT ai_contact_suggestions_decided_check CHECK ((status = 'waiting') = (decided_at IS NULL) AND (status = 'waiting') = (decided_by IS NULL))
);
CREATE INDEX ai_contact_suggestions_contact_idx ON ai_contact_suggestions (account_id, contact_id);

ALTER TABLE ai_contact_suggestions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_contact_suggestions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ai_contact_suggestions FROM PUBLIC;
CREATE POLICY tenant_read ON ai_contact_suggestions FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY agent_decide ON ai_contact_suggestions FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('agent') AND status = 'waiting')
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('agent') AND decided_by = app_user_id());
CREATE POLICY worker_all ON ai_contact_suggestions FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, UPDATE (status, decided_by, decided_at) ON ai_contact_suggestions TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_contact_suggestions TO bodhinox_worker;

COMMIT;
