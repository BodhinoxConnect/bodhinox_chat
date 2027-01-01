-- Backlog 62: one live login per Facebook user in a workspace. Stored rows have no user yet (empty ones never clash), and
-- meta_ad_connections_one_live still holds while this index is built.
-- A single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
-- If this fails (it can leave an INVALID index): DROP INDEX CONCURRENTLY IF EXISTS meta_ad_connections_one_per_user, then
-- prisma migrate resolve --rolled-back 20270501500100_meta_ad_one_per_user_idx, then deploy again.
CREATE UNIQUE INDEX CONCURRENTLY meta_ad_connections_one_per_user ON meta_ad_connections (account_id, meta_user_id) WHERE status IN ('active', 'token_invalid');
