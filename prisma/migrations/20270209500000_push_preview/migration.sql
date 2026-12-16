-- v1.1-k (push alerts that show the name and message, switch PUSH_PREVIEW_ENABLED, off by default).
--
-- notification_push_queue.conversation_id: the chat an entry is about, so the worker can build its alert
--   even when the member has no in-app row. Nullable, no foreign key: entries are short-lived and every
--   read filters by account_id. Written whatever the switch says; read only to build previews.
-- member_preferences.push_preview: the member's own choice to show names and messages in alerts.
-- workspace_inbox_settings.push_preview_forbidden: owners and admins can forbid it for everyone.
--
-- Additive: one nullable column and two constant defaults (no table rewrite). The tables' forced RLS
-- policies and table-level grants (20261102120000, 20261123013000) already cover the new columns.
SET LOCAL lock_timeout = '5s';

ALTER TABLE notification_push_queue ADD COLUMN conversation_id uuid;
ALTER TABLE member_preferences ADD COLUMN push_preview boolean NOT NULL DEFAULT false;
ALTER TABLE workspace_inbox_settings ADD COLUMN push_preview_forbidden boolean NOT NULL DEFAULT false;
