-- A04: validates what 20270413223000 added NOT VALID. Row writes go on meanwhile.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413223100_inbox_wait_reply_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE workspace_inbox_settings
  VALIDATE CONSTRAINT workspace_inbox_settings_wait_reply_text_check,
  VALIDATE CONSTRAINT workspace_inbox_settings_wait_reply_minutes_check,
  VALIDATE CONSTRAINT workspace_inbox_settings_wait_reply_complete_check;
COMMIT;
