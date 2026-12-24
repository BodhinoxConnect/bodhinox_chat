-- igp-b: serves the count of automatic public replies per hour of one Instagram account
-- (private-reply.ts postCommentPublicReply).
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block, and it does not block comment writes.
-- If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index;
-- drop it (DROP INDEX CONCURRENTLY instagram_comment_events_public_reply_hour_idx) and mark
-- the migration rolled back (prisma migrate resolve --rolled-back
-- 20270218500200_instagram_public_reply_hour_idx) before re-running. Additive.
CREATE INDEX CONCURRENTLY instagram_comment_events_public_reply_hour_idx
  ON instagram_comment_events (account_id, instagram_account_id, public_reply_at)
  WHERE public_reply_at IS NOT NULL;
