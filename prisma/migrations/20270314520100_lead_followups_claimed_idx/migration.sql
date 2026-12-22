-- fix-n: serves the count of today's automatic replies to ad leads of one workspace (lead-followup.ts claimDailySendTx).
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block, and it does not block lead writes.
-- If a deploy is interrupted mid-build, PostgreSQL leaves an INVALID index;
-- drop it (DROP INDEX CONCURRENTLY meta_lead_followups_claimed_idx) and mark
-- the migration rolled back (prisma migrate resolve --rolled-back
-- 20270314520100_lead_followups_claimed_idx) before re-running. Additive.
CREATE INDEX CONCURRENTLY meta_lead_followups_claimed_idx
  ON meta_lead_followups (account_id, send_claimed_at)
  WHERE send_claimed_at IS NOT NULL;
