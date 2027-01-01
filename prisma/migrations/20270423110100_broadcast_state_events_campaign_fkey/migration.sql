-- Backlog 312: a line belongs to a campaign of the same workspace and goes with it; a deleted workspace removes its campaigns and so
-- these lines (no key of its own to accounts: nothing more to lock while a campaign is sent).
-- Alone in its file: it briefly locks broadcasts. Validated in 20270423110300.
-- If this fails (lock timeout): prisma migrate resolve --rolled-back 20270423110100_broadcast_state_events_campaign_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcast_state_events ADD CONSTRAINT broadcast_state_events_campaign_fkey
  FOREIGN KEY (account_id, broadcast_id) REFERENCES broadcasts (account_id, id) ON DELETE CASCADE NOT VALID;
COMMIT;
