-- A04 (197): the reminders about a message, for the key of 20270413224700. Without it every message removed would read the whole table.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block. If a deploy is
-- interrupted mid-build, PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY conversation_reminders_message_idx) and mark the migration
-- rolled back (prisma migrate resolve --rolled-back 20270413224600_conversation_reminders_message_idx) before re-running.
CREATE INDEX CONCURRENTLY conversation_reminders_message_idx ON conversation_reminders (account_id, message_id) WHERE message_id IS NOT NULL;
