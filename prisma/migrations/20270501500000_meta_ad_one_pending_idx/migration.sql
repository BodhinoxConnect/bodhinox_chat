-- Backlog 62: a workspace connects one Facebook login at a time, also once meta_ad_connections_one_live is gone. That index still
-- holds while this one is built, so no stored row can break it. Code from before goes on connecting: its ON CONFLICT
-- (account_id) WHERE status <> 'disconnected' still finds meta_ad_connections_one_live.
-- A single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
-- If this fails (it can leave an INVALID index): DROP INDEX CONCURRENTLY IF EXISTS meta_ad_connections_one_pending, then
-- prisma migrate resolve --rolled-back 20270501500000_meta_ad_one_pending_idx, then deploy again.
CREATE UNIQUE INDEX CONCURRENTLY meta_ad_connections_one_pending ON meta_ad_connections (account_id) WHERE status = 'pending';
