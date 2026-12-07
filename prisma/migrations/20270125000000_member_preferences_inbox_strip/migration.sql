-- Inbox quick-chat strip: who each member's avatar strip shows after their pinned chats.
--
-- member_preferences.inbox_strip_mode: one of the strip's mode ids (expiring, recent, unread,
--   mine, pinned), or NULL when the member never chose (the strip shows expiring, today's
--   behaviour). The app validates the id against a fixed list (src/lib/inbox/window-strip.ts);
--   the database holds a size cap.
-- Additive: one nullable column; existing rows read as NULL. The table's RLS policies (members
--   read their workspace, each member writes only their own row) and grants already cover the
--   new column.
SET LOCAL lock_timeout = '5s';

ALTER TABLE member_preferences
  ADD COLUMN inbox_strip_mode text
    CONSTRAINT member_preferences_inbox_strip_mode_check
    CHECK (inbox_strip_mode IS NULL OR char_length(inbox_strip_mode) <= 24);
