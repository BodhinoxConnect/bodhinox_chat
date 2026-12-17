-- v1.3-d: the summary of failed automations counts a workspace's failed sequence steps by when they failed.
--
-- Built CONCURRENTLY: the worker writes sequence_message_sends continuously.
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
-- If a deploy is interrupted mid-build, drop the INVALID index (DROP INDEX CONCURRENTLY
-- sequence_message_sends_account_failed_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270216100300_sequence_sends_failed_idx) before re-running.
CREATE INDEX CONCURRENTLY sequence_message_sends_account_failed_idx ON sequence_message_sends (account_id, updated_at) WHERE status = 'failed';
