-- A01 feature 225: when messages of the running month were last removed from one of the contact's chats, so the contact
-- stays one of that month's active contacts (usage.ts). A time only, never content. Null for every existing row.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE contacts ADD COLUMN messages_removed_at timestamptz;
COMMIT;
