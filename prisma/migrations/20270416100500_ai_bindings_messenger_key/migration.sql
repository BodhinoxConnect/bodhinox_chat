-- v2.3-g: one row per agent and Facebook Page (20270416100400). The Page stands before the agent, so this one index also serves the
-- Page's foreign key and "which agents does this Page have"; ON CONFLICT names the columns in any order.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block. If a deploy is
-- interrupted mid-build, PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY ai_agent_account_bindings_messenger_key)
-- and mark the migration rolled back (prisma migrate resolve --rolled-back 20270416100500_ai_bindings_messenger_key) before re-running.
CREATE UNIQUE INDEX CONCURRENTLY ai_agent_account_bindings_messenger_key ON ai_agent_account_bindings (account_id, messenger_page_id, agent_id)
  WHERE messenger_page_id IS NOT NULL;
