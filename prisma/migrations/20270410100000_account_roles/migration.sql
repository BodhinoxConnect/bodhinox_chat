-- v3.2-a: account_roles, a workspace's own roles: a base role (admin, agent or viewer) minus what was taken away. The app
-- and the worker read their own workspace's; only the identity service writes, after it checked who asks.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE account_roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name text NOT NULL,
  base_role text NOT NULL,
  -- { <area>: none | viewer | agent | admin }; the areas are in src/lib/auth/route-areas.ts.
  access jsonb NOT NULL DEFAULT '{}'::jsonb,
  restricted_permissions text[] NOT NULL DEFAULT '{}',
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_roles_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 60 AND char_length(name) <= 60),
  CONSTRAINT account_roles_base_role_check CHECK (base_role IN ('admin','agent','viewer')),
  CONSTRAINT account_roles_access_check CHECK (jsonb_typeof(access) = 'object' AND pg_column_size(access) <= 4096),
  CONSTRAINT account_roles_restricted_check CHECK (cardinality(restricted_permissions) <= 100
    AND array_position(restricted_permissions, NULL) IS NULL),
  CONSTRAINT account_roles_account_id_id_key UNIQUE (account_id, id)
);
CREATE UNIQUE INDEX account_roles_account_name_key ON account_roles (account_id, lower(btrim(name)));

ALTER TABLE account_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_roles FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON account_roles FOR SELECT TO bodhinox_app,bodhinox_worker USING (account_id = app_account_id());
-- Sessions are read before there is a workspace context.
CREATE POLICY identity_auth ON account_roles FOR ALL TO bodhinox_auth USING (true) WITH CHECK (true);
-- FORCE RLS binds the owner's foreign-key checks and SECURITY DEFINER functions too.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY account_roles_migration_owner ON account_roles FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;
REVOKE ALL ON account_roles FROM PUBLIC, bodhinox_app, bodhinox_worker, bodhinox_auth;
GRANT SELECT ON account_roles TO bodhinox_app, bodhinox_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON account_roles TO bodhinox_auth;

COMMIT;
