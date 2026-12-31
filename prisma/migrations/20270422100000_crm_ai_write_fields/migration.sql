-- v3.4-e: crm_connections.ai_write_fields, the CRM fields the AI may propose a new value for (at most ten: name, label, type, options, when, auto).
-- An empty list: none. Read only while AI_CRM_WRITE_ENABLED is on. The app role may change this column too; the admin_update policy of
-- 20270225200000 still applies, and the server lets only the owner set "auto". The worker holds the whole table already.
-- Additive: a new column with a constant default (no table rewrite) and a check every row passes.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270422100000_crm_ai_write_fields.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE crm_connections ADD COLUMN ai_write_fields jsonb NOT NULL DEFAULT '[]'::jsonb
  CONSTRAINT crm_connections_ai_write_fields_check CHECK (jsonb_typeof(ai_write_fields) = 'array' AND octet_length(ai_write_fields::text) <= 8000);
GRANT SELECT (ai_write_fields), UPDATE (ai_write_fields) ON crm_connections TO bodhinox_app;

COMMIT;
