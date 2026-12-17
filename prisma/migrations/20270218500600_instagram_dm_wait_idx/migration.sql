-- igp-b: serves the latest reserved slots of one Instagram account's waiting comment DMs (private-reply.ts ownerLimitWait).
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block, and it does not block comment writes.
-- If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index;
-- drop it (DROP INDEX CONCURRENTLY instagram_comment_events_dm_wait_idx) and mark
-- the migration rolled back (prisma migrate resolve --rolled-back
-- 20270218500600_instagram_dm_wait_idx) before re-running. Additive.
CREATE INDEX CONCURRENTLY instagram_comment_events_dm_wait_idx
  ON instagram_comment_events (account_id, instagram_account_id, private_reply_wait_until)
  WHERE private_reply_status = 'queued' AND private_reply_wait_until IS NOT NULL;
