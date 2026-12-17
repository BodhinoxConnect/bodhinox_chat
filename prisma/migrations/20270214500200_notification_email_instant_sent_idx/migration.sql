-- v1.3-a: the hourly cap counts a member's instant emails of the last hour.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block. If a deploy is interrupted mid-build,
-- PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY
-- notification_email_queue_instant_sent_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270214500200_notification_email_instant_sent_idx)
-- before re-running.
CREATE INDEX CONCURRENTLY notification_email_queue_instant_sent_idx ON notification_email_queue (account_id, user_id, instant_sent_at) WHERE instant_sent_at IS NOT NULL;
