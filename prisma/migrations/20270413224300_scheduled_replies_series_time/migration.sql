-- A04 (218): a repeat has at most one message for each time, whatever two workers do.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block. If a deploy is
-- interrupted mid-build, PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY scheduled_replies_series_time) and mark the migration
-- rolled back (prisma migrate resolve --rolled-back 20270413224300_scheduled_replies_series_time) before re-running.
CREATE UNIQUE INDEX CONCURRENTLY scheduled_replies_series_time ON scheduled_replies (account_id, series_id, send_at) WHERE series_id IS NOT NULL;
