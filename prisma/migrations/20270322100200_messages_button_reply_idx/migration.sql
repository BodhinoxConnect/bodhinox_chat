-- v3.1-b (audience tools): "tapped button X of campaign Y" looks up the customer's button reply by the message it
-- answers, so only customer replies to a stored message are indexed.
--
-- Built CONCURRENTLY: messages is the busiest table, and a plain CREATE INDEX would block message writes
-- for the whole build. This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run
-- inside a transaction block. If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index;
-- drop it (DROP INDEX CONCURRENTLY messages_button_reply_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270322100200_messages_button_reply_idx) before re-running.
CREATE INDEX CONCURRENTLY messages_button_reply_idx ON messages (account_id, reply_to_message_id) WHERE reply_to_message_id IS NOT NULL AND sender_type = 'customer' AND content_type = 'interactive';
