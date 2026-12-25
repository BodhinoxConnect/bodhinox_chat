-- left-a: when a number takes calls, and the one message sent after a missed call (call-hours.ts, missed-call-message.ts).
-- call_hours_mode 'always' (as before), 'workspace' (the workspace working hours) or 'custom' (the number's own week in
-- call_hours, the same shape as workspace_inbox_settings.working_hours). The missed-call text goes only inside the
-- 24-hour window; outside it the chosen utility template goes, or nothing.
-- The table already forces RLS with admin-only writes and table-level grants. The check is NOT VALID here and validated in
-- 20270311100200. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE whatsapp_call_settings
  ADD COLUMN call_hours_mode text NOT NULL DEFAULT 'always',
  ADD COLUMN call_hours jsonb,
  ADD COLUMN missed_call_message_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN missed_call_message text,
  ADD COLUMN missed_call_template_name text,
  ADD COLUMN missed_call_template_language text;
ALTER TABLE whatsapp_call_settings ADD CONSTRAINT whatsapp_call_settings_call_hours_check CHECK (
  call_hours_mode IN ('always', 'workspace', 'custom')
  AND (call_hours IS NULL OR jsonb_typeof(call_hours) = 'object')
  AND (call_hours_mode <> 'custom' OR call_hours IS NOT NULL)
  AND (missed_call_message IS NULL OR char_length(missed_call_message) BETWEEN 1 AND 1024)
  AND ((missed_call_template_name IS NULL AND missed_call_template_language IS NULL)
    OR (missed_call_template_name IS NOT NULL AND missed_call_template_language IS NOT NULL
      AND char_length(missed_call_template_name) <= 512 AND missed_call_template_name ~ '^[a-z0-9_]+$'
      AND missed_call_template_language ~ '^[a-z]{2,3}(_[A-Z]{2})?$'))
  AND (NOT missed_call_message_enabled OR missed_call_message IS NOT NULL OR missed_call_template_name IS NOT NULL)
) NOT VALID;

COMMIT;
