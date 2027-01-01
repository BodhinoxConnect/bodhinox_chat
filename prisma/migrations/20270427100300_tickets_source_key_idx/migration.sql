-- Backlog 179: one ticket per source_key in a workspace, whatever repeats (Meta, a retry, a second worker).
-- A single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
-- If this fails (it can leave an INVALID index): DROP INDEX CONCURRENTLY IF EXISTS tickets_source_key_idx, then
-- prisma migrate resolve --rolled-back 20270427100300_tickets_source_key_idx, then deploy again.
CREATE UNIQUE INDEX CONCURRENTLY tickets_source_key_idx ON tickets (account_id, source_key) WHERE source_key IS NOT NULL;
