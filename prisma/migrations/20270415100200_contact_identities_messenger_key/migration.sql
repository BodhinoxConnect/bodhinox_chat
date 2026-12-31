-- v2.3-f: one contact per Messenger sender and Page (20270415100100). Also serves the Page's foreign key.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block. If a deploy is
-- interrupted mid-build, PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY contact_channel_identities_messenger_key)
-- and mark the migration rolled back (prisma migrate resolve --rolled-back 20270415100200_contact_identities_messenger_key) before re-running.
CREATE UNIQUE INDEX CONCURRENTLY contact_channel_identities_messenger_key ON contact_channel_identities (account_id, messenger_page_id, external_id)
  WHERE messenger_page_id IS NOT NULL;
