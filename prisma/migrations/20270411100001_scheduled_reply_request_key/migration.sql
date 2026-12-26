-- Safe resend for "Send later": POST /api/inbox/scheduled-replies takes an optional client_request_id, and a repeat by the
-- same member finds the row it made (src/lib/inbox/scheduled-replies.ts). client_request_hash is a SHA-256 of the request
-- body, because the row itself can be edited later. 20270411100002 adds the unique index that ON CONFLICT relies on.
-- Additive: two nullable columns under the table's own row security. The app role may set them only when it makes the row.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411100001_scheduled_reply_request_key, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE scheduled_replies ADD COLUMN client_request_id uuid;
ALTER TABLE scheduled_replies ADD COLUMN client_request_hash text;
GRANT INSERT (client_request_id, client_request_hash) ON scheduled_replies TO bodhinox_app;
COMMIT;
