-- v2.3-f: a member has a Page once.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block. If a deploy is
-- interrupted mid-build, PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY member_channel_grants_messenger_key) and mark
-- the migration rolled back (prisma migrate resolve --rolled-back 20270415100600_member_grants_messenger_key) before re-running.
CREATE UNIQUE INDEX CONCURRENTLY member_channel_grants_messenger_key ON member_channel_grants (account_id, user_id, messenger_page_id)
  WHERE messenger_page_id IS NOT NULL;
