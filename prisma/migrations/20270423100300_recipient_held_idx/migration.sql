-- Backlog 70 b: the people of a campaign whose message Meta holds, for the count on the campaign page. Nearly always empty.
--
-- Built CONCURRENTLY; a single statement on purpose. If a deploy is interrupted mid-build, drop the INVALID index
-- (DROP INDEX CONCURRENTLY broadcast_recipients_held_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270423100300_recipient_held_idx) before re-running.
CREATE INDEX CONCURRENTLY broadcast_recipients_held_idx ON broadcast_recipients (account_id, broadcast_id, held_at) WHERE held_at IS NOT NULL;
