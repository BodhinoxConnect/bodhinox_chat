-- Backlog 92: when this person's time comes, for a campaign with broadcasts.send_time_mode. The worker sets it when the campaign
-- starts and moves it to the next day when their time passed without a send. NULL = no time (every other campaign).
--
-- Additive: a nullable column (no rewrite). If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270411041100_recipient_send_after.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_recipients ADD COLUMN send_after timestamptz;

COMMIT;
