-- v1.4-b: browse reminders (behind BROWSE_REMINDER_ENABLED): the store's own switch, wait and template.
--
-- Written by admins only (the tenant_write policy); the server checks the template. No template = only buyers inside the
--   24-hour window are messaged.
-- Additive: columns with constant defaults (no rewrite); the check is validated in 20270221300100.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270221300000_browse_reminder_settings.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE shop_marketing_settings
  ADD COLUMN browse_reminder_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN browse_reminder_delay_minutes integer NOT NULL DEFAULT 120,
  ADD COLUMN browse_reminder_template_name text,
  ADD COLUMN browse_reminder_language text;
ALTER TABLE shop_marketing_settings ADD CONSTRAINT shop_marketing_settings_browse_check CHECK (
  browse_reminder_delay_minutes BETWEEN 30 AND 1440
  AND (browse_reminder_template_name IS NULL) = (browse_reminder_language IS NULL)
  AND char_length(coalesce(browse_reminder_template_name, '')) <= 512
  AND char_length(coalesce(browse_reminder_language, '')) <= 15) NOT VALID;
GRANT UPDATE (browse_reminder_enabled, browse_reminder_delay_minutes, browse_reminder_template_name, browse_reminder_language)
  ON shop_marketing_settings TO bodhinox_app;

COMMIT;
