-- v2.4-a: instagram_comment_events' catch-up columns, on their own: this transaction takes the busy comments table's
-- lock and no other existing table's (the FK's other end, instagram_comment_catchup_runs, is new and empty, created in
-- 20270304100000). Catalog-only changes: nullable columns without defaults and an FK added NOT VALID (validated in
-- 20270304100010; its index is built concurrently in 20270304100020). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- The run that recorded or took a comment (null for every live comment). Grants on the events table are table-level.
-- commented_at: the comment's own Meta time, set only by a catch-up run. received_at stays the insertion time, so
-- the owner's DM queue and analytics keep their order; the 7-day private-reply window counts from
-- COALESCE(commented_at, received_at).
ALTER TABLE instagram_comment_events ADD COLUMN catchup_run_id uuid;
ALTER TABLE instagram_comment_events ADD COLUMN commented_at timestamptz;
ALTER TABLE instagram_comment_events ADD CONSTRAINT instagram_comment_events_catchup_run_fkey
  FOREIGN KEY (account_id, catchup_run_id) REFERENCES instagram_comment_catchup_runs(account_id, id)
  ON DELETE SET NULL (catchup_run_id) NOT VALID;

COMMIT;
