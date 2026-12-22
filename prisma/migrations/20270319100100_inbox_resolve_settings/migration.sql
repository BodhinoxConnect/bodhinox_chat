-- v3.0-a: what happens after a member resolves a chat (behind RESOLVE_HANDBACK_ENABLED and RESOLVE_SUMMARY_ENABLED).
--
-- workspace_inbox_settings.resolve_handback_enabled: true (every workspace, until an admin turns it off) unpauses the
--   chat and, where the AI answers its channel, releases the assignee, so the next customer message goes to the bot.
-- workspace_inbox_settings.resolve_summary_enabled: false (every workspace, until an admin turns it on) because each
--   summary uses AI credits; true writes a short AI summary as a private note.
--
-- Additive: two columns with constant defaults (no table rewrite). The table's forced RLS policies and table-level
-- grants (members read, admins write, the worker reads) already cover them.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_inbox_settings ADD COLUMN IF NOT EXISTS resolve_handback_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS resolve_summary_enabled boolean NOT NULL DEFAULT false;

COMMIT;
