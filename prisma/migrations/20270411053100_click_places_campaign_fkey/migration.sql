-- Backlog 313 a: the numbers belong to a campaign of the same workspace and go with it. Alone in its file: it briefly locks broadcasts.
-- Validated in 20270411053300.
-- If this fails (lock timeout): prisma migrate resolve --rolled-back 20270411053100_click_places_campaign_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcast_click_places ADD CONSTRAINT broadcast_click_places_broadcast_fkey
  FOREIGN KEY (account_id, broadcast_id) REFERENCES broadcasts(account_id, id) ON DELETE CASCADE NOT VALID;
COMMIT;
