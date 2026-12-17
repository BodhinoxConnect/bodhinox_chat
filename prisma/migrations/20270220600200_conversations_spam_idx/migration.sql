-- spam-a: the Spam view in the list's order, and its count.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block, and it does not block chat writes.
-- If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index;
-- drop it (DROP INDEX CONCURRENTLY conversations_spam_idx) and mark the
-- migration rolled back (prisma migrate resolve --rolled-back
-- 20270220600200_conversations_spam_idx) before re-running. Additive.
CREATE INDEX CONCURRENTLY conversations_spam_idx
  ON conversations (account_id, last_message_at DESC NULLS LAST, id) WHERE spam_at IS NOT NULL;
