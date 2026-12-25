-- fix-d: serves the count of automatic hides per hour of one Instagram account (comment-auto-hide.ts queueAutoHide).
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block, and it does not block action writes.
-- If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index;
-- drop it (DROP INDEX CONCURRENTLY instagram_comment_actions_auto_hour_idx) and mark
-- the migration rolled back (prisma migrate resolve --rolled-back
-- 20270308400200_instagram_comment_actions_auto_hour_idx) before re-running. Additive.
CREATE INDEX CONCURRENTLY instagram_comment_actions_auto_hour_idx
  ON instagram_comment_actions (account_id, instagram_account_id, created_at)
  WHERE source = 'auto';
