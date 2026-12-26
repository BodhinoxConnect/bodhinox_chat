-- A04 (218): one live repeat for each chat. Also what the worker's look for repeats to stop reads.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block. If a deploy is
-- interrupted mid-build, PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY scheduled_replies_one_repeat) and mark the migration
-- rolled back (prisma migrate resolve --rolled-back 20270413224400_scheduled_replies_one_repeat) before re-running.
CREATE UNIQUE INDEX CONCURRENTLY scheduled_replies_one_repeat ON scheduled_replies (account_id, conversation_id)
  WHERE repeat_rule IS NOT NULL AND status IN ('pending','paused','sending');
