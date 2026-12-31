-- v2.3-a: one row per SMS and how it ended. Ids, codes and (never for a test or a code) the text; never a phone number: the contact has it.
-- Only the worker writes it. An admin may only mark one that is still open as sent (Settings > Needs review). dispatched_at is when it was
-- let through to the provider and counts towards the daily limit; it is cleared again when the provider refused it.
-- A removed connection leaves its rows; a deleted contact takes theirs along. crm_merge_contacts moves them by the foreign key.
-- New, empty table. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270412100200_sms_messages.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE sms_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id uuid,
  connection_id uuid,
  template_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('test', 'campaign', 'flow', 'store_rule', 'fallback', 'shop_code')),
  source_ref uuid,
  intent_key text NOT NULL CHECK (char_length(intent_key) BETWEEN 3 AND 300),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'accepted', 'delivered', 'failed', 'unclear', 'skipped')),
  reason_code text CHECK (reason_code ~ '^[a-z_]{1,40}$'),
  provider_code text CHECK (provider_code ~ '^[A-Za-z0-9_-]{1,40}$'),
  provider_message_id text CHECK (provider_message_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  parts smallint CHECK (parts BETWEEN 1 AND 100),
  body text CHECK (char_length(body) <= 2000),
  dispatched_at timestamptz,
  accepted_at timestamptz,
  delivered_at timestamptz,
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, intent_key),
  CHECK (body IS NULL OR source NOT IN ('test', 'shop_code')),
  FOREIGN KEY (account_id, contact_id) REFERENCES contacts(account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, connection_id) REFERENCES sms_connections(account_id, id) ON DELETE SET NULL (connection_id),
  FOREIGN KEY (account_id, template_id) REFERENCES sms_templates(account_id, id)
);
CREATE INDEX sms_messages_created_idx ON sms_messages (account_id, created_at DESC);
CREATE INDEX sms_messages_contact_idx ON sms_messages (account_id, contact_id, created_at DESC);
CREATE INDEX sms_messages_source_idx ON sms_messages (account_id, source, source_ref);
CREATE INDEX sms_messages_connection_idx ON sms_messages (account_id, connection_id);
CREATE INDEX sms_messages_dispatched_idx ON sms_messages (account_id, dispatched_at) WHERE dispatched_at IS NOT NULL;
CREATE INDEX sms_messages_template_idx ON sms_messages (account_id, template_id, accepted_at DESC NULLS LAST);
ALTER TABLE sms_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE sms_messages FORCE ROW LEVEL SECURITY;
REVOKE ALL ON sms_messages FROM PUBLIC;
CREATE POLICY admin_read ON sms_messages FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_mark_sent ON sms_messages FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin') AND status IN ('queued', 'unclear'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin') AND status = 'accepted');
CREATE POLICY worker_all ON sms_messages FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, UPDATE (status, reason_code, accepted_at) ON sms_messages TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sms_messages TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON sms_messages FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
