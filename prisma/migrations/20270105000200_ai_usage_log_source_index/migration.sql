-- Managed AI PR 2: one ai_usage_log row per metered source event and position, so a replayed
-- inbound message, task or request writes its usage rows once (settleAi inserts only when no row
-- for the event and position exists; the index makes that lookup cheap and settles a race). Partial: embedding rows and rows from before 20270105000000 have no source key.
-- Built CONCURRENTLY so logging keeps writing. If it fails: DROP INDEX CONCURRENTLY IF EXISTS
-- ai_usage_log_source_key and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270105000200_ai_usage_log_source_index); without it the
-- lookup is slower but rows are still written once.
CREATE UNIQUE INDEX CONCURRENTLY ai_usage_log_source_key ON ai_usage_log (account_id, source_key, log_seq) WHERE source_key IS NOT NULL;
