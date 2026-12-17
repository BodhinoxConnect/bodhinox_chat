-- v1.3-p: deleting a tag finds the campaigns that use it as their failure tag without scanning broadcasts.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction
-- block. If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index; drop it
-- (DROP INDEX CONCURRENTLY broadcasts_failed_tag_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270218400200_broadcasts_failed_tag_idx) before re-running.
CREATE INDEX CONCURRENTLY broadcasts_failed_tag_idx ON broadcasts (account_id, failed_tag_id) WHERE failed_tag_id IS NOT NULL;
