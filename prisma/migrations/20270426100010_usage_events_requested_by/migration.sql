-- Backlog 367: the member behind a ledger entry (a hold or settled use), what the member AI limit counts. NULL for automatic work.
-- No foreign key, as in ai_usage_log.requested_by. Additive, no default; the entries go after 13 months as before.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270426100010_usage_events_requested_by.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE usage_events ADD COLUMN requested_by uuid;
COMMIT;
