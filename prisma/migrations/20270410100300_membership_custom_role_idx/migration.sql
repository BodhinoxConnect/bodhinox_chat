-- The members of a custom role (v3.2-a): counted on the roles list, and checked when a role is deleted.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block. If a deploy is interrupted mid-build,
-- PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY
-- account_memberships_custom_role_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270410100300_membership_custom_role_idx)
-- before re-running.
CREATE INDEX CONCURRENTLY account_memberships_custom_role_idx ON account_memberships (account_id, custom_role_id) WHERE custom_role_id IS NOT NULL;
