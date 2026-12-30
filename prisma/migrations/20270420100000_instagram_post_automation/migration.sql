-- v3.3-e: an auto DM attached to an Instagram post before it is published, and a first comment under it (behind IG_PUBLISHING_ENABLED).
--   automation_flow_id, automation_code, automation_trigger_index  the comment automation that waits for this post: a trigger with
--            post_scope 'caption_code' and this code. The transaction that stores the post's media id also inserts the row of
--            instagram_caption_code_bindings (the worker may already do that), so the automation then listens to exactly this post.
--            Deleting the automation empties only automation_flow_id; the code stays, so the post can say what happened.
--   first_comment  a text our own account posts under the post once, after publishing, through dispatchOnce with the key
--            ig-first-comment:<post id>. status: none (not asked yet) -> waiting (its job is queued) -> posted | failed | unknown (never
--            sent again by itself). The result columns belong to the worker.
-- Admins write the first four columns, while the post is still changeable (the policies of 20270419100000).
-- Additive: new columns on a new, small table; the checks and the key are validated by 20270420100100.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270420100000_instagram_post_automation.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_scheduled_posts
  ADD COLUMN automation_flow_id uuid,
  ADD COLUMN automation_code text,
  ADD COLUMN automation_trigger_index smallint,
  ADD COLUMN first_comment text,
  ADD COLUMN first_comment_status text NOT NULL DEFAULT 'none',
  ADD COLUMN first_comment_id text,
  ADD COLUMN first_comment_reason text;

ALTER TABLE instagram_scheduled_posts ADD CONSTRAINT instagram_scheduled_posts_automation_check
  CHECK (automation_flow_id IS NULL OR (automation_code IS NOT NULL AND automation_trigger_index IS NOT NULL)) NOT VALID;
ALTER TABLE instagram_scheduled_posts ADD CONSTRAINT instagram_scheduled_posts_automation_code_check
  CHECK (automation_code ~ '^bx[a-z0-9]{4}$' AND automation_trigger_index BETWEEN 0 AND 20) NOT VALID;
ALTER TABLE instagram_scheduled_posts ADD CONSTRAINT instagram_scheduled_posts_first_comment_check
  CHECK (first_comment IS NULL OR (kind <> 'story' AND char_length(first_comment) BETWEEN 1 AND 2200)) NOT VALID;
ALTER TABLE instagram_scheduled_posts ADD CONSTRAINT instagram_scheduled_posts_first_comment_status_check
  CHECK (first_comment_status IN ('none','waiting','posted','failed','unknown') AND (first_comment_status = 'none' OR first_comment IS NOT NULL)
    AND (first_comment_status <> 'waiting' OR media_id IS NOT NULL)) NOT VALID;
ALTER TABLE instagram_scheduled_posts ADD CONSTRAINT instagram_scheduled_posts_first_comment_result_check
  CHECK (first_comment_id ~ '^\d{1,32}$' AND first_comment_reason ~ '^[a-z0-9_]{1,64}$') NOT VALID;
ALTER TABLE instagram_scheduled_posts ADD CONSTRAINT instagram_scheduled_posts_automation_flow_fkey
  FOREIGN KEY (account_id, automation_flow_id) REFERENCES flows(account_id, id) ON DELETE SET NULL (automation_flow_id) NOT VALID;

-- One code waits for one post; a cancelled or failed post gives it free. The table is small, so no CONCURRENTLY.
CREATE UNIQUE INDEX instagram_scheduled_posts_automation_key ON instagram_scheduled_posts (account_id, automation_flow_id, automation_code)
  WHERE automation_flow_id IS NOT NULL AND status NOT IN ('cancelled','failed');

GRANT INSERT (automation_flow_id, automation_code, automation_trigger_index, first_comment) ON instagram_scheduled_posts TO bodhinox_app;
GRANT UPDATE (automation_flow_id, automation_code, automation_trigger_index, first_comment) ON instagram_scheduled_posts TO bodhinox_app;

COMMIT;
