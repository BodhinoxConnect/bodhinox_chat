-- v1.3-n (message log): a workspace's outgoing messages, newest first, with the id as tie-break, so every
-- keyset page reads only its own rows.
--
-- Built CONCURRENTLY: messages is the busiest table, and a plain CREATE INDEX would block message writes
-- for the whole build. This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run
-- inside a transaction block. If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index;
-- drop it (DROP INDEX CONCURRENTLY messages_outbound_log_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270217500200_messages_outbound_log_idx) before re-running.
CREATE INDEX CONCURRENTLY messages_outbound_log_idx ON messages (account_id, created_at DESC, id DESC) WHERE sender_type <> 'customer';
