-- v3.0-b: the inbox's Blocked view starts from the few blocked contacts
-- instead of walking the whole list.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block, and it does not block contact writes.
-- If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index;
-- drop it (DROP INDEX CONCURRENTLY contacts_blocked_idx) and mark the
-- migration rolled back (prisma migrate resolve --rolled-back
-- 20270320100000_contacts_blocked_idx) before re-running. Additive.
CREATE INDEX CONCURRENTLY contacts_blocked_idx ON contacts (account_id, id) WHERE blocked_at IS NOT NULL;
