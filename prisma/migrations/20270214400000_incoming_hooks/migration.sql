-- v1.2-d: incoming webhook links. An outside tool (Zapier, Pabbly, a form) posts to /api/hooks/in/<token>; the link's
-- mapping picks the phone and other values, and one action runs (save the contact, send a template, start a flow).
--
-- incoming_hooks: one row per link. The token is stored as a SHA-256 hash the app role can never read; the public
--   route resolves it through one SECURITY DEFINER lookup (worker only, enabled links only).
-- incoming_hook_receipts: one row per accepted post, once per dedupe key. The posted body is never stored: `fields`
--   holds only the mapped values, is cleared when the receipt settles (kept while its send needs review, 7 days at
--   most) and is not readable by the app role.
--
-- New tables only; inert while INCOMING_HOOKS_ENABLED is off. If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270214400000_incoming_hooks.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE incoming_hooks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) >= 1 AND char_length(name) <= 80),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  token_prefix text NOT NULL CHECK (char_length(token_prefix) BETWEEN 8 AND 16),
  enabled boolean NOT NULL DEFAULT true,
  action text NOT NULL CHECK (action IN ('save_contact','send_template','start_flow')),
  mapping jsonb NOT NULL CHECK (jsonb_typeof(mapping) = 'object' AND octet_length(mapping::text) <= 16384),
  template_name text CHECK (char_length(template_name) BETWEEN 1 AND 512),
  template_language text CHECK (char_length(template_language) BETWEEN 1 AND 20),
  whatsapp_config_id uuid,
  -- No foreign key: re-checked against the workspace at save and in the job.
  flow_id uuid,
  default_country_code text CHECK (default_country_code ~ '^[1-9][0-9]{0,2}$'),
  hourly_cap integer NOT NULL DEFAULT 500 CHECK (hourly_cap BETWEEN 1 AND 5000),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_received_at timestamptz,
  UNIQUE (account_id, id),
  CHECK ((action = 'send_template') = (template_name IS NOT NULL)),
  CHECK ((action = 'start_flow') = (flow_id IS NOT NULL)),
  FOREIGN KEY (account_id, whatsapp_config_id) REFERENCES whatsapp_config(account_id, id)
    ON DELETE SET NULL (whatsapp_config_id)
);

CREATE TABLE incoming_hook_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  hook_id uuid NOT NULL,
  dedupe_key text NOT NULL CHECK (char_length(dedupe_key) BETWEEN 3 AND 64),
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received','done','skipped','failed','needs_review')),
  reason text CHECK (reason ~ '^[a-z_]{1,40}$'),
  fields jsonb CHECK (fields IS NULL OR (jsonb_typeof(fields) = 'object' AND octet_length(fields::text) <= 262144)),
  consent boolean,
  contact_id uuid,
  received_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  FOREIGN KEY (account_id, hook_id) REFERENCES incoming_hooks(account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, contact_id) REFERENCES contacts(account_id, id) ON DELETE SET NULL (contact_id),
  UNIQUE (account_id, hook_id, dedupe_key)
);
CREATE INDEX incoming_hook_receipts_list_idx ON incoming_hook_receipts (account_id, hook_id, received_at DESC);
CREATE INDEX incoming_hook_receipts_contact_idx ON incoming_hook_receipts (account_id, contact_id) WHERE contact_id IS NOT NULL;

ALTER TABLE incoming_hooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE incoming_hooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON incoming_hooks FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY tenant_write ON incoming_hooks FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_touch ON incoming_hooks FOR UPDATE TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- Every column but token_hash.
GRANT SELECT (id, account_id, name, token_prefix, enabled, action, mapping, template_name, template_language,
  whatsapp_config_id, flow_id, default_country_code, hourly_cap, created_by, created_at, updated_at, last_received_at)
  ON incoming_hooks TO bodhinox_app;
GRANT INSERT, DELETE ON incoming_hooks TO bodhinox_app;
GRANT UPDATE (name, enabled, action, mapping, template_name, template_language, whatsapp_config_id, flow_id,
  default_country_code, hourly_cap, token_hash, token_prefix, updated_at) ON incoming_hooks TO bodhinox_app;
GRANT SELECT ON incoming_hooks TO bodhinox_worker;
GRANT UPDATE (last_received_at) ON incoming_hooks TO bodhinox_worker;

ALTER TABLE incoming_hook_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE incoming_hook_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY admin_read ON incoming_hook_receipts FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY worker_write ON incoming_hook_receipts FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- Never `fields` (the mapped values) and never the dedupe key.
GRANT SELECT (id, account_id, hook_id, status, reason, consent, contact_id, received_at, settled_at)
  ON incoming_hook_receipts TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON incoming_hook_receipts TO bodhinox_worker;

-- The only cross-tenant lookup the public route needs: token hash -> enabled link.
CREATE FUNCTION resolve_incoming_hook(p_token_hash text) RETURNS TABLE (hook_id uuid, account_id uuid, hourly_cap integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT h.id, h.account_id, h.hourly_cap FROM incoming_hooks h WHERE h.token_hash = p_token_hash AND h.enabled
$$;
-- FORCE RLS applies to the owner too; this policy grants the definer its projection.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY incoming_hooks_migration_owner ON incoming_hooks FOR SELECT TO %I USING (true)', current_user);
END $$;
REVOKE ALL ON FUNCTION resolve_incoming_hook(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_incoming_hook(text) TO bodhinox_worker;

COMMIT;
