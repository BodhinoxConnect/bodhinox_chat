-- Backlog 313 a: validates the keys 20270411053100 and 20270411053200 added NOT VALID (a lighter lock, so reads and writes go on).
-- If this fails: prisma migrate resolve --rolled-back 20270411053300_click_places_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcast_click_places VALIDATE CONSTRAINT broadcast_click_places_broadcast_fkey;
ALTER TABLE broadcast_click_places VALIDATE CONSTRAINT broadcast_click_places_variant_fkey;
COMMIT;
