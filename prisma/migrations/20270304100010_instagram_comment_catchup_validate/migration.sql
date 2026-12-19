-- v2.4-a: validates the catch-up run FK added NOT VALID in 20270304100005 (every existing row has a null
-- catchup_run_id, so this only reads). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE instagram_comment_events VALIDATE CONSTRAINT instagram_comment_events_catchup_run_fkey;
COMMIT;
