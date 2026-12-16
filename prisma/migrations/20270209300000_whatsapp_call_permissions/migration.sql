-- v2.0-c (call permissions and calling the customer). Additive.
--
-- whatsapp_call_permissions: the current permission of one contact on one number ('pending' = asked, no
-- reply yet). A temporary grant carries expires_at; Meta sends nothing when it runs out, so readers compare it.
--
-- whatsapp_call_permission_events: append-only log of requests and replies. It supplies our own limits
-- (1 request in 24 hours, 2 in 7 days), makes a replayed reply a no-op (unique wamid), allows one automatic
-- request per missed call (unique call_id), and is what the chat shows as lines. outcome NULL = in flight;
-- 'uncertain' is never sent again.
--
-- Both are written only by the worker role, read by the app role, and go with the contact, the number and the
-- workspace. No domain_outbox trigger.
--
-- whatsapp_call_settings gains the automatic request switch and the number's permission template (made in
-- WhatsApp Manager); its check is validated in 20270209300100.
-- whatsapp_calls: one live outbound call per contact, an index for the dialing sweep, and
-- crm_accounts_for_call_sweep() re-created as a superset of 20270205300000_whatsapp_calling ('dialing' for more
-- than 3 minutes).
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE whatsapp_call_permissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  whatsapp_config_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'none' CHECK (status IN ('none', 'pending', 'granted', 'declined')),
  is_permanent boolean NOT NULL DEFAULT false,
  expires_at timestamptz,
  response_source text CHECK (response_source IS NULL OR response_source IN ('user_action', 'automatic', 'sync')),
  last_request_at timestamptz,
  last_request_by uuid,
  last_reply_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, whatsapp_config_id, contact_id),
  FOREIGN KEY (account_id, whatsapp_config_id) REFERENCES whatsapp_config(account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, contact_id) REFERENCES contacts(account_id, id) ON DELETE CASCADE,
  CONSTRAINT whatsapp_call_permissions_granted_only CHECK (status = 'granted' OR (NOT is_permanent AND expires_at IS NULL))
);
CREATE INDEX whatsapp_call_permissions_updated_idx ON whatsapp_call_permissions (account_id, updated_at DESC, id DESC);

CREATE TABLE whatsapp_call_permission_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  whatsapp_config_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  conversation_id uuid,
  kind text NOT NULL CHECK (kind IN ('requested', 'granted', 'declined')),
  source text NOT NULL CHECK (source IN ('agent', 'auto_missed', 'user_action', 'automatic')),
  via text CHECK (via IS NULL OR via IN ('freeform', 'template')),
  outcome text CHECK (outcome IS NULL OR outcome IN ('sent', 'refused', 'uncertain')),
  meta_error_code integer,
  is_permanent boolean NOT NULL DEFAULT false,
  expires_at timestamptz,
  actor_user_id uuid,
  call_id uuid,
  wamid text CHECK (wamid IS NULL OR char_length(wamid) BETWEEN 1 AND 300),
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, whatsapp_config_id) REFERENCES whatsapp_config(account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, contact_id) REFERENCES contacts(account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, conversation_id) REFERENCES conversations(account_id, id) ON DELETE SET NULL (conversation_id),
  FOREIGN KEY (account_id, call_id) REFERENCES whatsapp_calls(account_id, id) ON DELETE SET NULL (call_id)
);
-- A replayed reply inserts nothing.
CREATE UNIQUE INDEX whatsapp_call_permission_events_wamid_key ON whatsapp_call_permission_events (account_id, wamid) WHERE wamid IS NOT NULL;
-- One automatic request per missed call.
CREATE UNIQUE INDEX whatsapp_call_permission_events_call_key ON whatsapp_call_permission_events (account_id, call_id)
  WHERE call_id IS NOT NULL AND kind = 'requested';
CREATE INDEX whatsapp_call_permission_events_pair_idx
  ON whatsapp_call_permission_events (account_id, contact_id, whatsapp_config_id, occurred_at DESC);

ALTER TABLE whatsapp_call_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_call_permissions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_call_permissions FROM PUBLIC;
CREATE POLICY tenant_read ON whatsapp_call_permissions FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_rows ON whatsapp_call_permissions FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON whatsapp_call_permissions TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON whatsapp_call_permissions TO bodhinox_worker;

ALTER TABLE whatsapp_call_permission_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_call_permission_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON whatsapp_call_permission_events FROM PUBLIC;
CREATE POLICY tenant_read ON whatsapp_call_permission_events FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id());
CREATE POLICY worker_rows ON whatsapp_call_permission_events FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT ON whatsapp_call_permission_events TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON whatsapp_call_permission_events TO bodhinox_worker;

ALTER TABLE whatsapp_call_settings
  ADD COLUMN auto_permission_request boolean NOT NULL DEFAULT false,
  ADD COLUMN permission_template_name text,
  ADD COLUMN permission_template_language text;
ALTER TABLE whatsapp_call_settings ADD CONSTRAINT whatsapp_call_settings_permission_template_check CHECK (
  (permission_template_name IS NULL AND permission_template_language IS NULL)
  OR (permission_template_name IS NOT NULL AND permission_template_language IS NOT NULL
    AND char_length(permission_template_name) <= 512 AND permission_template_name ~ '^[a-z0-9_]+$' AND permission_template_language ~ '^[a-z]{2,3}(_[A-Z]{2})?$')) NOT VALID;

-- No outbound call exists before this release, so neither index can fail or take long.
CREATE UNIQUE INDEX whatsapp_calls_live_outbound_contact_key ON whatsapp_calls (account_id, contact_id)
  WHERE direction = 'outbound' AND status IN ('dialing', 'accepted'); -- additive-exception: small table, no outbound rows yet, lock bounded by lock_timeout
CREATE INDEX whatsapp_calls_dialing_idx ON whatsapp_calls (started_at) WHERE status = 'dialing'; -- additive-exception: small table, no dialing rows yet, lock bounded by lock_timeout

CREATE OR REPLACE FUNCTION crm_accounts_for_call_sweep() RETURNS TABLE(account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT DISTINCT c.account_id FROM whatsapp_calls c
  WHERE (c.status = 'ringing' AND c.started_at < now() - interval '90 seconds')
     OR (c.status = 'accepted' AND COALESCE(c.accepted_at, c.started_at) < now() - interval '4 hours')
     OR (c.status = 'dialing' AND c.started_at < now() - interval '3 minutes')
$$;
REVOKE ALL ON FUNCTION crm_accounts_for_call_sweep() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_accounts_for_call_sweep() TO bodhinox_worker;
COMMIT;
