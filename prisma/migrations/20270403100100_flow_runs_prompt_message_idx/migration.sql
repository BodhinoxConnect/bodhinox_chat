-- A01 feature 225 (clear messages, delete chat): the flow runs whose last question is a message. Without it the
-- foreign key's SET NULL would read the workspace's whole table for every message removed. Built CONCURRENTLY.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block. If a deploy is interrupted mid-build,
-- PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY
-- flow_runs_prompt_message_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270403100100_flow_runs_prompt_message_idx)
-- before re-running.
CREATE INDEX CONCURRENTLY flow_runs_prompt_message_idx ON flow_runs (account_id, last_prompt_message_id) WHERE last_prompt_message_id IS NOT NULL;
