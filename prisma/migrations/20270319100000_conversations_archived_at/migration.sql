-- v3.0-a: archive a resolved chat (behind INBOX_ARCHIVE_ENABLED, src/lib/inbox/resolve-flags.ts).
--   conversations.archived_at  when a member archived the chat
-- A chat is archived only while it is also closed and archived_at >= resolved_at. So any reopen (a new customer
-- message, a member, a flow) brings it back at once, and a later resolve does not hide it again: no trigger is needed.
-- Additive: nullable without a default (no table rewrite) and covered by the table's grants and policies. Ignored while
-- the switch is off.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS archived_at timestamptz;

COMMIT;
