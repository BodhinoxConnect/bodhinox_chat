-- v3.0-d (automatic contact owner, switch CONTACT_OWNER_AUTO_ENABLED, off by default).
--
-- workspace_inbox_settings.auto_contact_owner: when a chat is assigned by hand or by a rule and its contact has no
--   owner, the assignee becomes the owner. Read only while the switch is on; false is today's behaviour.
--
-- Additive: one column with a constant default (no table rewrite). The table's forced RLS policies and
-- table-level grants (members read, admins write, the worker reads) already cover the new column, so no
-- grant or policy changes.
-- If the table is busy this fails with nothing applied: run
--   prisma migrate resolve --rolled-back 20270320200100_auto_contact_owner
-- and deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_inbox_settings ADD COLUMN IF NOT EXISTS auto_contact_owner boolean NOT NULL DEFAULT false;

COMMIT;
