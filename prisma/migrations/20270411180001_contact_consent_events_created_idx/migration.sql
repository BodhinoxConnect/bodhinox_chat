-- S10a: the opt-in report reads one workspace's consent events of a period; the only other index starts with the contact.
-- Built CONCURRENTLY: contacts' triggers write here, and a plain CREATE INDEX would block those writes for the whole build.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block. If a deploy is interrupted mid-build,
-- PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY
-- contact_consent_events_created_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270411180001_contact_consent_events_created_idx)
-- before re-running.
CREATE INDEX CONCURRENTLY contact_consent_events_created_idx ON contact_consent_events (account_id, created_at);
