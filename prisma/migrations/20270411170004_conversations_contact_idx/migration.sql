-- S7c: every chat of a contact on any channel, for the segment rule "last active" and the bulk opt-in's check for a later
-- customer message. The three unique indexes on (account_id, contact_id, ...) are partial, one per channel.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block. If a deploy is interrupted mid-build,
-- PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY
-- conversations_contact_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270411170004_conversations_contact_idx)
-- before re-running.
CREATE INDEX CONCURRENTLY conversations_contact_idx ON conversations (account_id, contact_id);
