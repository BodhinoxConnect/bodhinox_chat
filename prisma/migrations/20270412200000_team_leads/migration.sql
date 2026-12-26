-- v3.2-b: a member of a team can be its lead. While the workspace's agents see only their own chats (agent_visibility
-- 'assigned', next migration) a lead also sees the chats of that team. The admin write policy of team_members covers the column.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE team_members ADD COLUMN is_lead boolean NOT NULL DEFAULT false;
GRANT UPDATE (is_lead) ON team_members TO bodhinox_app;

COMMIT;
