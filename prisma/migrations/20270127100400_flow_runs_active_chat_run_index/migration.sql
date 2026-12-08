-- P3 row 10a: one active *chat* run per conversation. The guard of
-- 20261102100500_flow_runs_active_per_conversation (idx_one_active_run_per_conversation) moves to chat
-- runs only, so an event run (run_kind 'event', send and end) neither blocks nor is blocked by a chat
-- run waiting on the customer. Strictly looser than the old index, so existing rows cannot violate it.
-- The old index is dropped by 20270127100600 only after this one exists, so the table is never unguarded.
--
-- Built CONCURRENTLY: the flow engine writes flow_runs on every inbound message that matches a flow.
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a
-- transaction block. If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index; drop it
-- (DROP INDEX CONCURRENTLY idx_one_active_chat_run_per_conversation) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270127100400_flow_runs_active_chat_run_index) before re-running.
CREATE UNIQUE INDEX CONCURRENTLY idx_one_active_chat_run_per_conversation
  ON flow_runs (account_id, contact_id, conversation_id) NULLS NOT DISTINCT
  WHERE status = 'active' AND run_kind = 'chat';
