-- igp-a: ignore replies under comments (behind INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED).
--
-- instagram_comment_events.parent_comment_id   the comment this one replies to (Meta's parent_id); NULL for a
--                                              top-level comment, or when Meta did not say. Written by the worker,
--                                              switch on or off; the app role keeps its table-level SELECT only.
-- instagram_accounts.ignore_thread_replies     per account, on by default: such a comment starts no flow, rule or AI
--                                              draft. The app role may read it; only the worker writes it.
-- Both tables already force RLS. A constant default does not rewrite the table.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_comment_events ADD COLUMN parent_comment_id text;
ALTER TABLE instagram_comment_events ADD CONSTRAINT instagram_comment_events_parent_comment_id_check
  CHECK (parent_comment_id IS NULL OR parent_comment_id ~ '^\d{1,32}$') NOT VALID;

ALTER TABLE instagram_accounts ADD COLUMN ignore_thread_replies boolean NOT NULL DEFAULT true;
GRANT SELECT (ignore_thread_replies) ON instagram_accounts TO bodhinox_app;

COMMIT;
