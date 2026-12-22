-- ie-c (assignment by workload, switch ROUTING_WORKLOAD_ENABLED, off by default).
--
-- workspace_inbox_settings.auto_assign_method: how automatic assignment picks among several members.
--   'round_robin' (the default, today's behaviour) takes turns; 'fewest_open' picks the member with the
--   fewest open chats. Read only while the switch is on.
--
-- Additive: one column with a constant default (no table rewrite). The table's forced RLS policies and
-- table-level grants (members read, admins write, the worker reads) already cover the new column, so no
-- grant or policy changes. The check is validated in 20270313100100_auto_assign_method_validate.
-- If the table is busy this fails with nothing applied: run
--   prisma migrate resolve --rolled-back 20270313100000_auto_assign_method
-- and deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_inbox_settings ADD COLUMN IF NOT EXISTS auto_assign_method text NOT NULL DEFAULT 'round_robin';
ALTER TABLE workspace_inbox_settings ADD CONSTRAINT workspace_inbox_settings_auto_assign_method_check
  CHECK (auto_assign_method IN ('round_robin','fewest_open')) NOT VALID;

COMMIT;
