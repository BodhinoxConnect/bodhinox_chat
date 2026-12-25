-- A01 feature 225: the unclear sends that name a contact. Without it deleting or merging a contact would read the
-- workspace's whole table. Partial: almost no row has one. Built CONCURRENTLY.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block. If a deploy is interrupted mid-build,
-- PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY
-- outbound_intents_contact_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270403100800_outbound_intents_contact_idx)
-- before re-running.
CREATE INDEX CONCURRENTLY outbound_intents_contact_idx ON outbound_intents (account_id, contact_id) WHERE contact_id IS NOT NULL;
