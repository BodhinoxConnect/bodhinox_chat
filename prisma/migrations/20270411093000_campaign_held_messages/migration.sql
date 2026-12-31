-- Backlog 70 b: since when Meta holds the message of this person to check the reactions. NULL = not held. Written only while
-- CAMPAIGN_HELD_ENABLED is on; the next report of Meta empties it. The index is 20270411093200.
--
-- Additive: a nullable column without a default (no rewrite). If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270411093000_campaign_held_messages.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_recipients ADD COLUMN held_at timestamptz;

COMMIT;
