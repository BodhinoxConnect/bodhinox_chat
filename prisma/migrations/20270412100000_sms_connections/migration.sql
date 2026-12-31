-- v2.3-a: SMS foundation (SMS_ENABLED, off by default): the provider connection and the DLT sender names.
--
-- sms_connections  one provider account per workspace, the customer's own. credentials_enc (API key and token, encrypted by encryption.ts) is
--                  readable by the worker role only; the app role reads the rest and writes nothing. The provider host is built from region.
-- sms_senders      DLT headers without the operator's -P/-S/-T/-G ending. Members read, admins write; archived, never deleted.
-- resolve_sms_connection(uuid)  the workspace of a delivery report's connection id, before a tenant is known (worker role only).
-- New, empty tables. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270412100000_sms_connections.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE sms_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('exotel')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'key_invalid')),
  credentials_enc text NOT NULL CHECK (char_length(credentials_enc) BETWEEN 1 AND 4096),
  account_sid text NOT NULL CHECK (account_sid ~ '^[A-Za-z0-9_-]{2,64}$'),
  region text NOT NULL CHECK (region IN ('in', 'sg')),
  dlt_entity_id text NOT NULL CHECK (dlt_entity_id ~ '^[0-9]{10,25}$'),
  daily_limit integer NOT NULL DEFAULT 1000 CHECK (daily_limit BETWEEN 1 AND 100000),
  last_error_code text CHECK (last_error_code ~ '^[a-z_]{1,40}$'),
  last_sent_at timestamptz,
  connected_by uuid,
  connected_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id),
  UNIQUE (account_id, id)
);
ALTER TABLE sms_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE sms_connections FORCE ROW LEVEL SECURITY;
REVOKE ALL ON sms_connections FROM PUBLIC;
CREATE POLICY tenant_read ON sms_connections FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY worker_all ON sms_connections FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
-- Every column except credentials_enc; no writes.
GRANT SELECT (id, account_id, provider, status, account_sid, region, dlt_entity_id, daily_limit, last_error_code, last_sent_at,
  connected_by, connected_at, created_at, updated_at) ON sms_connections TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sms_connections TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON sms_connections FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE FUNCTION resolve_sms_connection(p_id uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT c.account_id FROM sms_connections c WHERE c.id = p_id
$$;
-- FORCE RLS applies to the owner too; this policy grants the definer its projection.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY sms_connections_migration_owner ON sms_connections FOR SELECT TO %I USING (true)', current_user);
END $$;
REVOKE ALL ON FUNCTION resolve_sms_connection(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_sms_connection(uuid) TO bodhinox_worker;

CREATE TABLE sms_senders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  header text NOT NULL CHECK (header ~ '^[A-Za-z0-9]{3,11}$'),
  "use" text NOT NULL CHECK ("use" IN ('service', 'promotional')),
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id)
);
CREATE UNIQUE INDEX sms_senders_header_key ON sms_senders (account_id, lower(header));
ALTER TABLE sms_senders ENABLE ROW LEVEL SECURITY;
ALTER TABLE sms_senders FORCE ROW LEVEL SECURITY;
REVOKE ALL ON sms_senders FROM PUBLIC;
CREATE POLICY tenant_read ON sms_senders FOR SELECT TO bodhinox_app, bodhinox_worker
  USING (account_id = app_account_id());
CREATE POLICY admin_insert ON sms_senders FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
CREATE POLICY admin_update ON sms_senders FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND app_write_allowed('admin'))
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('admin'));
GRANT SELECT, INSERT ON sms_senders TO bodhinox_app;
GRANT UPDATE ("use", archived_at) ON sms_senders TO bodhinox_app;
GRANT SELECT ON sms_senders TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON sms_senders FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
