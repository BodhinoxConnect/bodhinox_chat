-- A04 (203, 229), read only while INBOX_CLOSE_TOOLS_ENABLED is on:
--   auto_resolve_after_minutes  10 to 43200 (30 days); empty = the hours in auto_resolve_after_hours count.
--   close_reason_mode           off | ask (can be skipped) | compulsory.
-- Additive: no table rewrite. Covered by the table's grants and policies. Checks validated in 20270413210700.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413210400_inbox_close_settings, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE workspace_inbox_settings ADD COLUMN auto_resolve_after_minutes integer;
ALTER TABLE workspace_inbox_settings ADD COLUMN close_reason_mode text NOT NULL DEFAULT 'off';
ALTER TABLE workspace_inbox_settings ADD CONSTRAINT workspace_inbox_settings_auto_resolve_minutes_check
  CHECK (auto_resolve_after_minutes BETWEEN 10 AND 43200) NOT VALID;
ALTER TABLE workspace_inbox_settings ADD CONSTRAINT workspace_inbox_settings_close_reason_mode_check
  CHECK (close_reason_mode IN ('off', 'ask', 'compulsory')) NOT VALID;
COMMIT;
