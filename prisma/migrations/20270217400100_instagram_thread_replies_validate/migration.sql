-- igp-a: validates the check added NOT VALID in 20270217400000_instagram_thread_replies (reads the table, writes do not wait).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_comment_events VALIDATE CONSTRAINT instagram_comment_events_parent_comment_id_check;

COMMIT;
