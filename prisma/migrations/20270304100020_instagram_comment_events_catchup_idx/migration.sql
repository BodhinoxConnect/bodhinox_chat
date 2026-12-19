-- v2.4-a: the catch-up dialog counts a run's reply outcomes by catchup_run_id, and ON DELETE SET NULL from
-- instagram_comment_catchup_runs finds a run's comments; without this index both would read every comment.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block, and it does not block comment writes.
-- If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index;
-- drop it (DROP INDEX CONCURRENTLY instagram_comment_events_catchup_idx) and mark
-- the migration rolled back (prisma migrate resolve --rolled-back
-- 20270304100020_instagram_comment_events_catchup_idx) before re-running. Additive.
CREATE INDEX CONCURRENTLY instagram_comment_events_catchup_idx
  ON instagram_comment_events (account_id, catchup_run_id) WHERE catchup_run_id IS NOT NULL;
