-- left-c (keep a customer-deleted WhatsApp message with a label, behind WHATSAPP_MESSAGE_DELETE_ENABLED).
--
-- workspace_inbox_settings.keep_customer_deleted_messages: false (every workspace, until an admin changes it) erases
--   a message the customer deleted, as v1.1-r does; true keeps its text and file and only marks it as deleted.
--
-- Additive: one column with a constant default (no table rewrite). The table's forced RLS policies and
-- table-level grants (members read, admins write, the worker reads) already cover the new column.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_inbox_settings ADD COLUMN IF NOT EXISTS keep_customer_deleted_messages boolean NOT NULL DEFAULT false;

COMMIT;
