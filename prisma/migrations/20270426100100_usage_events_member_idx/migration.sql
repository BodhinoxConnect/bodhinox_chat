-- Backlog 367: one member's AI use in a month, summed before each of their calls while they have a limit. Partial, so automatic work
-- costs nothing. CONCURRENTLY, alone in its file: usage_events gets a row per AI call. If the build is interrupted, drop the INVALID
-- index (DROP INDEX CONCURRENTLY usage_events_member_idx) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270426100100_usage_events_member_idx) before running it again.
CREATE INDEX CONCURRENTLY usage_events_member_idx ON usage_events (account_id, period, requested_by) WHERE requested_by IS NOT NULL;
