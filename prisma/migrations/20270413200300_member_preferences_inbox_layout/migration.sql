-- A03 (216, switch INBOX_FIND_TOOLS_ENABLED, off by default): how each member arranged the inbox: hidden menu sections, card
-- order, what the inbox opens on and whether shortcuts are on (src/lib/inbox/inbox-layout.ts checks it on every read and
-- write). NULL when they never chose. The table's policies (a member writes only their own row) and grants cover it.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE member_preferences
  ADD COLUMN inbox_layout jsonb
    CONSTRAINT member_preferences_inbox_layout_check
    CHECK (inbox_layout IS NULL OR (jsonb_typeof(inbox_layout) = 'object' AND pg_column_size(inbox_layout) <= 4096));
COMMIT;
