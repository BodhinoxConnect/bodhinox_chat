-- Backlog 92: a campaign's waiting people by their time: who is due, who has no time yet, and the next time.
--
-- Built CONCURRENTLY; a single statement on purpose. If a deploy is interrupted mid-build, drop the INVALID index
-- (DROP INDEX CONCURRENTLY broadcast_recipients_send_after_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270411041200_recipient_send_after_idx) before re-running.
CREATE INDEX CONCURRENTLY broadcast_recipients_send_after_idx ON broadcast_recipients (account_id, broadcast_id, send_after, id) WHERE status = 'pending';
