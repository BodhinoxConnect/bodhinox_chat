-- v3.0-a: the Archived view in the list's order.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block, and it does not block chat writes.
-- If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index;
-- drop it (DROP INDEX CONCURRENTLY conversations_archived_idx) and mark the
-- migration rolled back (prisma migrate resolve --rolled-back
-- 20270319100200_conversations_archived_idx) before re-running. Additive.
CREATE INDEX CONCURRENTLY conversations_archived_idx
  ON conversations (account_id, last_message_at DESC NULLS LAST, id) WHERE archived_at IS NOT NULL;
