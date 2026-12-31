-- v3.3-a: validates the checks added NOT VALID in 20270417100000 and 20270417100010 (reads the tables, writes do not wait).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_accounts VALIDATE CONSTRAINT instagram_accounts_public_reply_min_wordings_check;
ALTER TABLE instagram_comment_events VALIDATE CONSTRAINT instagram_comment_events_public_reply_variant_check;

COMMIT;
