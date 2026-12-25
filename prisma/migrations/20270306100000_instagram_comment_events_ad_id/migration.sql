-- v2.4-c: Meta's media.ad_id for comments on ads (digits only; the business's own ad id, not customer content).
-- Stored on every live comment even while IG_AD_COMMENTS_ENABLED is off. ad_title and original_media_id are never
-- stored. RLS is already forced on this table and its table-level grants cover the new column. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE instagram_comment_events ADD COLUMN ad_id text;
ALTER TABLE instagram_comment_events ADD CONSTRAINT instagram_comment_events_ad_id_check
  CHECK (ad_id IS NULL OR ad_id ~ '^[0-9]{1,32}$') NOT VALID;
COMMIT;
