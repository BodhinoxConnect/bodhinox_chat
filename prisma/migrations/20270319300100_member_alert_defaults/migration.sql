-- v3.0-g: the workspace's default alerts for new members, only used while MESSAGE_SOUND_ENABLED is on.
--
-- workspace_alert_settings.member_default_alerts: NULL = no defaults, else
--   { "events": { "<event>": { "in_app": bool, "email": bool, "push": bool } }, "sound": bool, "sound_volume": 0..100 }.
--   The app validates the content (src/lib/notifications/member-alert-defaults.ts); the database holds a type and size check.
-- workspace_alert_settings.member_defaults_since: when defaults were first saved (kept on later edits, NULL once
--   removed). Only members who joined at or after it get them.
-- Additive: two nullable columns. The table's RLS policies (members and the worker read, admins write) and
--   grants already cover them.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_alert_settings
  ADD COLUMN member_default_alerts jsonb
    CONSTRAINT workspace_alert_settings_member_default_alerts_check
    CHECK (member_default_alerts IS NULL
      OR (jsonb_typeof(member_default_alerts) = 'object' AND octet_length(member_default_alerts::text) <= 8000)),
  ADD COLUMN member_defaults_since timestamptz;

COMMIT;
