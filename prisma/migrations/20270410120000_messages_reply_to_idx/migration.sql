-- A01 feature 225 (clear messages, delete chat): the replies that quote a message. Without it the
-- foreign key's SET NULL would read the workspace's whole table for every message removed. Built CONCURRENTLY.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block. If a deploy is interrupted mid-build,
-- PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY
-- messages_reply_to_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270410120000_messages_reply_to_idx)
-- before re-running.
CREATE INDEX CONCURRENTLY messages_reply_to_idx ON messages (account_id, reply_to_message_id) WHERE reply_to_message_id IS NOT NULL;
