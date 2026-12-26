-- A03 (233), acts only while INBOX_TEAM_TOOLS_ENABLED is on: a new chat goes to its contact's owner before the assignment
-- rules, and a call in a chat nobody has rings that owner first. Additive: a constant default, no table rewrite. Covered by the
-- table's grants and policies.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413220000_route_to_contact_owner, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE workspace_inbox_settings ADD COLUMN route_to_contact_owner boolean NOT NULL DEFAULT false;
COMMIT;
