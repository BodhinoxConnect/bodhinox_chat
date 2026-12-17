-- v1.4-e: messages.send_route, see 20270221400000 (why this is a file of its own, too).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270221400020_messages_send_route.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE messages ADD COLUMN send_route text;
ALTER TABLE messages ADD CONSTRAINT messages_send_route_check
  CHECK (send_route IS NULL OR send_route IN ('marketing_api')) NOT VALID;

COMMIT;
