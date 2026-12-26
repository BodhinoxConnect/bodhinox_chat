-- A01 (sort the chat list, switch INBOX_CHAT_TOOLS_ENABLED, off by default): the order each member chose.
-- NULL when they never chose (newest first). The app checks the value against a fixed list (src/lib/inbox/inbox-filters.ts
-- LIST_SORTS); the database holds a size cap. Additive: one nullable column; the table's RLS policies (a member writes only
-- their own row) and grants already cover it.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE member_preferences
  ADD COLUMN inbox_sort text
    CONSTRAINT member_preferences_inbox_sort_check
    CHECK (inbox_sort IS NULL OR char_length(inbox_sort) <= 24);
COMMIT;
