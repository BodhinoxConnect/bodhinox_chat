-- v2.4-c: validates the ad id check added NOT VALID in 20270306100000 (every existing row has a null ad_id, so this
-- only reads). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE instagram_comment_events VALIDATE CONSTRAINT instagram_comment_events_ad_id_check;
COMMIT;
