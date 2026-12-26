-- A03 (222, switch INBOX_FIND_TOOLS_ENABLED, off by default): a member archives their own alerts. Nothing is deleted. An
-- archived alert is always a read one, so the unread number needs no new query. The app role may change read_at (as before)
-- and archived_at only, and by the policies of the table only on the member's own alerts. Validated in 20270412140500.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270412140400_notifications_archived_at, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE notifications ADD COLUMN archived_at timestamptz;
ALTER TABLE notifications ADD CONSTRAINT notifications_archived_read_check CHECK (archived_at IS NULL OR read_at IS NOT NULL) NOT VALID;
GRANT UPDATE (archived_at) ON notifications TO bodhinox_app;
COMMIT;
