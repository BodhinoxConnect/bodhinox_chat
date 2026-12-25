-- A01 feature 225 (clear messages, delete chat): the ad click a message came from. Without it the
-- foreign key's SET NULL would read the workspace's whole table for every message removed. Built CONCURRENTLY.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block. If a deploy is interrupted mid-build,
-- PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY
-- ad_referrals_message_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270403100200_ad_referrals_message_idx)
-- before re-running.
CREATE INDEX CONCURRENTLY ad_referrals_message_idx ON ad_referrals (account_id, message_id) WHERE message_id IS NOT NULL;
