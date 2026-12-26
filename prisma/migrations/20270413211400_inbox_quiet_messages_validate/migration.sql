-- A04: validates what 20270413211200 added NOT VALID. Row writes go on meanwhile.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413211400_inbox_quiet_messages_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE workspace_inbox_settings
  VALIDATE CONSTRAINT workspace_inbox_settings_quiet_messages_check;
COMMIT;
