-- v3.2-b: a third value of workspace_inbox_settings.agent_visibility. 'assigned': agents see their own and unassigned
-- chats, team leads also the chats of the teams they lead. Existing rows keep their value. Validated in the next migration.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411100100_agent_visibility_assigned.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_inbox_settings DROP CONSTRAINT workspace_inbox_settings_agent_visibility_check; -- additive-exception: re-added below as a superset
ALTER TABLE workspace_inbox_settings ADD CONSTRAINT workspace_inbox_settings_agent_visibility_check
  CHECK (agent_visibility IN ('all','assigned_or_team','assigned')) NOT VALID;

COMMIT;
