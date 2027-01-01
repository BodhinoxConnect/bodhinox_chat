-- Backlog 254: validates the check of 20270428200000. VALIDATE CONSTRAINT holds SHARE UPDATE EXCLUSIVE, so reads and writes continue.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270428200100_instagram_comment_open_chat_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_comment_events VALIDATE CONSTRAINT instagram_comment_events_private_reply_status_check;

COMMIT;
