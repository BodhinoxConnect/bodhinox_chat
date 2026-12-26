-- One scheduled reply per member and client_request_id (createScheduledReply's ON CONFLICT DO NOTHING).
-- If this fails, an invalid index is left behind: DROP INDEX CONCURRENTLY IF EXISTS scheduled_replies_request_key,
-- then prisma migrate resolve --rolled-back 20270411100002_scheduled_replies_request_key_idx, then deploy again.
CREATE UNIQUE INDEX CONCURRENTLY scheduled_replies_request_key ON scheduled_replies (account_id, created_by_user_id, client_request_id) WHERE client_request_id IS NOT NULL;
