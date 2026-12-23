-- v2.2-e: what customer_tickets_due_accounts() and the due sweep read every minute.
-- If this fails (it can leave an INVALID index): DROP INDEX CONCURRENTLY IF EXISTS tickets_due_open_idx, then
-- prisma migrate resolve --rolled-back 20270316100100_tickets_due_open_idx, then deploy again.
CREATE INDEX CONCURRENTLY tickets_due_open_idx ON tickets (due_at)
  WHERE due_at IS NOT NULL AND status IN ('open','pending') AND (due_alert_sent_at IS NULL OR overdue_marked_at IS NULL);
