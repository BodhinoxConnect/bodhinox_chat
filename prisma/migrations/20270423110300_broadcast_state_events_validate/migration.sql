-- Backlog 312: validates the key 20270423110100 added NOT VALID (a lighter lock, so reads and writes go on).
-- If this fails: prisma migrate resolve --rolled-back 20270423110300_broadcast_state_events_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcast_state_events VALIDATE CONSTRAINT broadcast_state_events_campaign_fkey;
COMMIT;
