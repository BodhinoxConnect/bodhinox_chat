-- A03 (235), acts only while INBOX_TEAM_TOOLS_ENABLED is on: WhatsApp text replies written by a member start with the name
-- that member chose for customers. Additive: a constant default, no table rewrite. Covered by the table's grants and policies.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413221000_show_agent_name, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE workspace_inbox_settings ADD COLUMN show_agent_name boolean NOT NULL DEFAULT false;
COMMIT;
