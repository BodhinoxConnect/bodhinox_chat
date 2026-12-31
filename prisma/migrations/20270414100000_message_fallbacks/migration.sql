-- v2.3-d: a backup on another channel when WhatsApp certainly could not deliver (SEND_FALLBACK_ENABLED, off by default).
--
-- message_fallbacks       one row per source message that has, or may need, a backup. source_key names the message for good (a campaign's person, or
--                         the send's own intent key without the workspace), so the unique key refuses a second backup however often anything runs.
--                         rule is frozen when the message is sent. "values" can hold personal data: no role but the worker reads it, and the check
--                         empties it when the backup ends.
-- message_fallback_steps  one row per channel tried, claimed before anything is sent. Only SMS for now; another channel is a second row.
-- Ids and codes only. Members read them, only the worker writes. A deleted contact takes its rows along (key in 20270414100400), and
-- crm_merge_contacts moves them by that key. source_id has no key: it points at one of four tables.
-- New, empty tables. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270414100000_message_fallbacks.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE message_fallbacks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  source_kind text NOT NULL CHECK (source_kind IN ('campaign', 'flow', 'store_rule', 'order_message')),
  source_key text NOT NULL CHECK (char_length(source_key) BETWEEN 3 AND 300),
  source_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  provider_message_id text CHECK (char_length(provider_message_id) BETWEEN 1 AND 300),
  rule jsonb NOT NULL CHECK (jsonb_typeof(rule) = 'object' AND octet_length(rule::text) <= 20000),
  "values" jsonb CHECK (jsonb_typeof("values") = 'object'),
  state text NOT NULL CHECK (state IN ('armed', 'waiting', 'running', 'done', 'stopped')),
  reason_code integer,
  stop_reason text CHECK (stop_reason ~ '^[a-z_]{1,40}$'),
  due_at timestamptz,
  expires_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, source_key),
  CHECK (state NOT IN ('waiting', 'running') OR (reason_code IS NOT NULL AND due_at IS NOT NULL AND expires_at IS NOT NULL)),
  CHECK ("values" IS NULL OR state IN ('armed', 'waiting', 'running')),
  CHECK ((state = 'stopped') = (stop_reason IS NOT NULL))
);
CREATE INDEX message_fallbacks_provider_idx ON message_fallbacks (account_id, provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX message_fallbacks_source_idx ON message_fallbacks (account_id, source_kind, source_id);
CREATE INDEX message_fallbacks_contact_idx ON message_fallbacks (account_id, contact_id);
CREATE INDEX message_fallbacks_created_idx ON message_fallbacks (account_id, created_at);
ALTER TABLE message_fallbacks ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_fallbacks FORCE ROW LEVEL SECURITY;
REVOKE ALL ON message_fallbacks FROM PUBLIC;
CREATE POLICY tenant_read ON message_fallbacks FOR SELECT TO bodhinox_app USING (account_id = app_account_id());
CREATE POLICY worker_all ON message_fallbacks FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT (id, account_id, source_kind, source_key, source_id, contact_id, provider_message_id, state, reason_code, stop_reason, due_at, expires_at,
  ended_at, created_at, updated_at) ON message_fallbacks TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON message_fallbacks TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON message_fallbacks FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE message_fallback_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  fallback_id uuid NOT NULL,
  position smallint NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 9),
  channel text NOT NULL CHECK (channel IN ('sms')),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'accepted', 'delivered', 'failed', 'unclear', 'skipped')),
  reason_code text CHECK (reason_code ~ '^[a-z_]{1,40}$'),
  sms_message_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (fallback_id, channel),
  FOREIGN KEY (account_id, fallback_id) REFERENCES message_fallbacks(account_id, id) ON DELETE CASCADE
);
CREATE INDEX message_fallback_steps_fallback_idx ON message_fallback_steps (account_id, fallback_id);
CREATE INDEX message_fallback_steps_sms_idx ON message_fallback_steps (account_id, sms_message_id) WHERE sms_message_id IS NOT NULL;
ALTER TABLE message_fallback_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_fallback_steps FORCE ROW LEVEL SECURITY;
REVOKE ALL ON message_fallback_steps FROM PUBLIC;
CREATE POLICY tenant_read ON message_fallback_steps FOR SELECT TO bodhinox_app USING (account_id = app_account_id());
CREATE POLICY worker_all ON message_fallback_steps FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON message_fallback_steps TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON message_fallback_steps TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON message_fallback_steps FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
