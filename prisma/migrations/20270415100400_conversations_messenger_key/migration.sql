-- v2.3-f: one Messenger chat per contact and Page.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block. If a deploy is
-- interrupted mid-build, PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY idx_conversations_messenger_contact_page)
-- and mark the migration rolled back (prisma migrate resolve --rolled-back 20270415100400_conversations_messenger_key) before re-running.
CREATE UNIQUE INDEX CONCURRENTLY idx_conversations_messenger_contact_page ON conversations (account_id, contact_id, messenger_page_id)
  WHERE channel = 'messenger';
