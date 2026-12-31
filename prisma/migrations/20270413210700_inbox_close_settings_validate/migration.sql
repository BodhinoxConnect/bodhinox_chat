-- A04: validates what 20270413210400 added NOT VALID. Row writes go on meanwhile.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413210700_inbox_close_settings_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE workspace_inbox_settings
  VALIDATE CONSTRAINT workspace_inbox_settings_auto_resolve_minutes_check,
  VALIDATE CONSTRAINT workspace_inbox_settings_close_reason_mode_check;
COMMIT;
