-- igp-e: validates the checks added NOT VALID in 20270220200000 and 20270220200010 (reads the tables, writes do not wait).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_accounts VALIDATE CONSTRAINT instagram_accounts_auto_hide_words_check;
ALTER TABLE instagram_comment_actions VALIDATE CONSTRAINT instagram_comment_actions_source_check;
ALTER TABLE instagram_comment_actions VALIDATE CONSTRAINT instagram_comment_actions_reason_check;
ALTER TABLE instagram_comment_actions VALIDATE CONSTRAINT instagram_comment_actions_auto_check;

COMMIT;
