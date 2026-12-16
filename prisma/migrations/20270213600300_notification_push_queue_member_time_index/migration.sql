-- v1.1-l: the 5-minute window and the hourly cap count a member's recent rows on every inbound message. notification_push_queue
-- rows are never deleted, and its other indexes do not cover sent rows by time.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block. If a deploy is interrupted mid-build,
-- PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY
-- notification_push_queue_member_time_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270213600300_notification_push_queue_member_time_index)
-- before re-running.
CREATE INDEX CONCURRENTLY notification_push_queue_member_time_idx ON notification_push_queue (account_id, user_id, created_at);
