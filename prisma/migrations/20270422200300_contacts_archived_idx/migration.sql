-- A07 (152): the archived contacts of a workspace, for the view that shows only them. Partial: most contacts are never archived.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block. If a deploy is
-- interrupted mid-build, PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY contacts_archived_idx) and mark the
-- migration rolled back (prisma migrate resolve --rolled-back 20270422200300_contacts_archived_idx) before re-running. Additive.
CREATE INDEX CONCURRENTLY contacts_archived_idx ON contacts (account_id, id) WHERE archived_at IS NOT NULL;
