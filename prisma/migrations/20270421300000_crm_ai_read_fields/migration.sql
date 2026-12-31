-- v3.4-d: crm_connections.ai_read_fields, the names of the shown CRM fields (display_fields) that the AI may use when it answers customers.
-- An empty list: none. Read only while AI_CRM_READ_ENABLED is on. The app role may change this column too; the admin_update policy of
-- 20270225200000 still applies. The worker holds the whole table already.
-- Additive: a new column with a constant default (no table rewrite) and a check every row passes.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421300000_crm_ai_read_fields.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE crm_connections ADD COLUMN ai_read_fields jsonb NOT NULL DEFAULT '[]'::jsonb
  CONSTRAINT crm_connections_ai_read_fields_check CHECK (jsonb_typeof(ai_read_fields) = 'array' AND octet_length(ai_read_fields::text) <= 2000);
GRANT SELECT (ai_read_fields), UPDATE (ai_read_fields) ON crm_connections TO bodhinox_app;

COMMIT;
