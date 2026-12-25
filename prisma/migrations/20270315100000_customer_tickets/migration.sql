-- v2.2-d: customer tickets, part 1 (behind CUSTOMER_TICKETS_ENABLED; the tables stay empty while it is off). Additive.
--
-- tickets          a customer's request, opened from a chat. contact_id, conversation_id and message_id say what it is about
--                  and never change (no UPDATE grant); deleting that record clears only the link. Subject and description are
--                  staff text, never logged.
-- ticket_events    its history: append-only, enum words, ids and times only (never the text of a subject or description).
-- ticket_counters  the next number of each workspace. Numbers never come from a sequence shared by workspaces.
-- Who may see a ticket on a chat is decided in src/lib/customer-tickets/core.ts (the chat's own rule). The worker only reads
-- tickets and deletes those of an erased customer. The keys to contacts, conversations, messages, account_memberships and
-- teams come in the next five files, one each: adding a key locks the table it points at.
-- Rollback: unset the switch; the tables can stay.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE ticket_counters (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  next_number integer NOT NULL DEFAULT 1 CHECK (next_number > 0)
);

ALTER TABLE ticket_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_counters FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ticket_counters FROM PUBLIC;
CREATE POLICY tenant_read ON ticket_counters FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON ticket_counters FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('agent'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('agent'));
GRANT SELECT, INSERT, UPDATE (next_number) ON ticket_counters TO bodhinox_app;

CREATE TABLE tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  number integer NOT NULL CHECK (number > 0),
  subject text NOT NULL CHECK (char_length(btrim(subject)) BETWEEN 1 AND 200),
  description text CHECK (description IS NULL OR char_length(description) BETWEEN 1 AND 4000),
  status text NOT NULL DEFAULT 'open' CONSTRAINT tickets_status_check CHECK (status IN ('open','pending','solved','closed')),
  priority text NOT NULL DEFAULT 'normal' CONSTRAINT tickets_priority_check CHECK (priority IN ('low','normal','high','urgent')),
  due_at timestamptz,
  assigned_to uuid,
  team_id uuid,
  contact_id uuid,
  conversation_id uuid,
  message_id uuid,
  created_by uuid,
  solved_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, number)
);
CREATE INDEX tickets_status_idx ON tickets (account_id, status, due_at);
CREATE INDEX tickets_contact_idx ON tickets (account_id, contact_id) WHERE contact_id IS NOT NULL;
CREATE INDEX tickets_conversation_idx ON tickets (account_id, conversation_id) WHERE conversation_id IS NOT NULL;
CREATE INDEX tickets_message_idx ON tickets (account_id, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX tickets_assignee_idx ON tickets (account_id, assigned_to) WHERE assigned_to IS NOT NULL;
CREATE INDEX tickets_team_idx ON tickets (account_id, team_id) WHERE team_id IS NOT NULL;

ALTER TABLE tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE tickets FORCE ROW LEVEL SECURITY;
REVOKE ALL ON tickets FROM PUBLIC;
CREATE POLICY tenant_read ON tickets FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON tickets FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('agent'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY worker_erase ON tickets FOR DELETE TO bodhinox_worker
  USING (account_id = app_account_id());
GRANT SELECT, INSERT ON tickets TO bodhinox_app;
GRANT UPDATE (subject, description, status, priority, due_at, assigned_to, team_id, solved_at, closed_at, updated_at) ON tickets TO bodhinox_app;
GRANT SELECT, DELETE ON tickets TO bodhinox_worker;

CREATE TABLE ticket_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  ticket_id uuid NOT NULL,
  actor_id uuid,
  kind text NOT NULL CONSTRAINT ticket_events_kind_check
    CHECK (kind IN ('created','status','priority','assignee','team','due','subject','description')),
  from_value text CHECK (from_value IS NULL OR char_length(from_value) <= 64),
  to_value text CHECK (to_value IS NULL OR char_length(to_value) <= 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id, ticket_id) REFERENCES tickets(account_id, id) ON DELETE CASCADE
);
CREATE INDEX ticket_events_ticket_idx ON ticket_events (account_id, ticket_id, created_at);

ALTER TABLE ticket_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ticket_events FROM PUBLIC;
CREATE POLICY tenant_read ON ticket_events FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_insert ON ticket_events FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('agent'));
GRANT SELECT, INSERT ON ticket_events TO bodhinox_app;
GRANT SELECT ON ticket_events TO bodhinox_worker;

COMMIT;
