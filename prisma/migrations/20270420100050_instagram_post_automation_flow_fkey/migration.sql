-- v3.3-e: the automation of a post is one of the post's own workspace. Deleting it empties only automation_flow_id: the post stays.
-- No row is written here. Validated in 20270420100100.
-- The foreign key locks two tables in use, in the order a deleted workspace or automation reaches them: flows, then the posts.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270420100050_instagram_post_automation_flow_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';

LOCK TABLE flows IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE instagram_scheduled_posts IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE instagram_scheduled_posts ADD CONSTRAINT instagram_scheduled_posts_automation_flow_fkey
  FOREIGN KEY (account_id, automation_flow_id) REFERENCES flows(account_id, id) ON DELETE SET NULL (automation_flow_id) NOT VALID;

COMMIT;
