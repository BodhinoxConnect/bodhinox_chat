-- v2.2-e: customer tickets, part 2 (behind CUSTOMER_TICKETS_ENABLED; the tables stay empty while it is off). Additive.
--
-- ticket_fields            the workspace's own ticket fields (admins). Apart from custom_fields, which are the contact's: a
--                          ticket field must not appear in audiences, campaigns, the public API or the plan's field count.
--                          The type is fixed once made (no UPDATE grant).
-- ticket_field_values      a ticket's values, as text checked by src/lib/customer-tickets/core.ts; staff text, never logged.
-- ticket_views             a member's private saved views of the Tickets page.
-- ticket_settings          the "your ticket is solved" message: off until an admin writes a text and turns it on.
-- ticket_customer_notices  one row per requested message (one per ticket and status change). The app only adds a row; the
--                          worker decides, sends once and writes the outcome. The message text is never stored here.
-- The keys to tickets come in the next file: adding a key locks the table it points at.
-- Rollback: unset the switch; the tables can stay.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE ticket_fields (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  field_type text NOT NULL CHECK (field_type IN ('text','number','date','choice')),
  choices jsonb CHECK (choices IS NULL OR jsonb_typeof(choices) = 'array'),
  position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id)
);
CREATE UNIQUE INDEX ticket_fields_name_idx ON ticket_fields (account_id, lower(name));

ALTER TABLE ticket_fields ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_fields FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ticket_fields FROM PUBLIC;
CREATE POLICY tenant_read ON ticket_fields FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON ticket_fields FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, DELETE, UPDATE (name, choices, position) ON ticket_fields TO bodhinox_app;

CREATE TABLE ticket_field_values (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  ticket_id uuid NOT NULL,
  field_id uuid NOT NULL,
  value text NOT NULL CHECK (char_length(value) BETWEEN 1 AND 1000),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, ticket_id, field_id),
  FOREIGN KEY (account_id, field_id) REFERENCES ticket_fields(account_id, id) ON DELETE CASCADE
);
CREATE INDEX ticket_field_values_field_idx ON ticket_field_values (account_id, field_id);

ALTER TABLE ticket_field_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_field_values FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ticket_field_values FROM PUBLIC;
CREATE POLICY tenant_read ON ticket_field_values FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON ticket_field_values FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('agent'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('agent'));
GRANT SELECT, INSERT, DELETE, UPDATE (value, updated_at) ON ticket_field_values TO bodhinox_app;

CREATE TABLE ticket_views (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  -- Audit identity only (no foreign key): a removed member's views can no longer be reached.
  user_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  filters jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(filters) = 'object' AND pg_column_size(filters) <= 8192),
  position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id)
);
CREATE INDEX ticket_views_user_idx ON ticket_views (account_id, user_id, position);

ALTER TABLE ticket_views ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_views FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ticket_views FROM PUBLIC;
CREATE POLICY own_rows ON ticket_views FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id())
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id());
GRANT SELECT, INSERT, DELETE, UPDATE (name, filters, position) ON ticket_views TO bodhinox_app;

CREATE TABLE ticket_settings (
  account_id uuid PRIMARY KEY DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  solved_message_enabled boolean NOT NULL DEFAULT false,
  solved_message_text text CHECK (solved_message_text IS NULL OR char_length(btrim(solved_message_text)) BETWEEN 1 AND 1000),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT solved_message_enabled OR solved_message_text IS NOT NULL)
);

ALTER TABLE ticket_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ticket_settings FROM PUBLIC;
CREATE POLICY tenant_read ON ticket_settings FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON ticket_settings FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT, UPDATE (solved_message_enabled, solved_message_text, updated_by, updated_at) ON ticket_settings TO bodhinox_app;
GRANT SELECT ON ticket_settings TO bodhinox_worker;

CREATE TABLE ticket_customer_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid REFERENCES accounts(id) ON DELETE CASCADE,
  ticket_id uuid NOT NULL,
  -- The ticket_events row of the change to 'solved'.
  event_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  requested_by uuid,
  status text NOT NULL DEFAULT 'pending' CONSTRAINT ticket_customer_notices_status_check
    CHECK (status IN ('pending','sending','sent','skipped','failed','unknown')),
  reason text CONSTRAINT ticket_customer_notices_reason_check CHECK (reason IS NULL OR reason IN
    ('switch_off','setting_off','reopened','no_chat','channel','contact','blocked','workspace','window_closed','provider_rejected','not_sent')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, event_id)
);
CREATE INDEX ticket_customer_notices_ticket_idx ON ticket_customer_notices (account_id, ticket_id, created_at);

ALTER TABLE ticket_customer_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_customer_notices FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ticket_customer_notices FROM PUBLIC;
CREATE POLICY tenant_read ON ticket_customer_notices FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_insert ON ticket_customer_notices FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('agent'));
CREATE POLICY worker_update ON ticket_customer_notices FOR UPDATE TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT ON ticket_customer_notices TO bodhinox_app;
GRANT SELECT, UPDATE (status, reason, updated_at) ON ticket_customer_notices TO bodhinox_worker;

COMMIT;
