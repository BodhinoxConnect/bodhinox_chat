-- igp-e: a comment is hidden automatically at most once, whatever happens to it later
-- (comment-auto-hide.ts queueAutoHide). Also serves the "already hidden by a rule" lookups.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block, and it does not block writes.
-- If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index;
-- drop it (DROP INDEX CONCURRENTLY instagram_comment_actions_auto_idx) and mark
-- the migration rolled back (prisma migrate resolve --rolled-back
-- 20270220200200_instagram_comment_actions_auto_idx) before re-running. Additive.
CREATE UNIQUE INDEX CONCURRENTLY instagram_comment_actions_auto_idx
  ON instagram_comment_actions (account_id, instagram_account_id, comment_id)
  WHERE source = 'auto';
