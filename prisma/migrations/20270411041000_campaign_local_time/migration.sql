-- Backlog 92: a campaign that reaches each person at a time of day where they are (behind CAMPAIGN_LOCAL_TIME_ENABLED).
--
-- broadcasts.send_time_mode: 'local' (everybody at local_start) or 'best' (at the hour they write most, else local_start); NULL = as before.
-- broadcasts.local_start, local_latest: minutes after midnight where the person is; nobody gets it at or after local_latest.
-- broadcasts.waiting_reason also takes 'local_time': the campaign goes on when the next people's time comes.
--
-- Additive: nullable columns (no rewrite). The checks are validated in 20270411041300. If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270411041000_campaign_local_time.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts
  ADD COLUMN send_time_mode text,
  ADD COLUMN local_start smallint,
  ADD COLUMN local_latest smallint;
-- IS TRUE: a mode without its times must fail, not pass as unknown.
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_send_time_check CHECK (
  (send_time_mode IS NULL AND local_start IS NULL AND local_latest IS NULL) OR
  (send_time_mode IN ('local', 'best') AND local_start >= 0 AND local_latest <= 1439 AND local_latest >= local_start + 60) IS TRUE) NOT VALID;
ALTER TABLE broadcasts DROP CONSTRAINT broadcasts_waiting_reason_check; -- additive-exception: replaced at once below by a superset check (adds local_time)
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_waiting_reason_check
  CHECK (waiting_reason IS NULL OR waiting_reason IN ('daily_limit', 'local_time')) NOT VALID;

COMMIT;
