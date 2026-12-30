-- v3.3-e: validates what 20270420100000 and 20270420100050 added NOT VALID. VALIDATE CONSTRAINT holds SHARE UPDATE EXCLUSIVE, so reads and writes continue.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270420100100_instagram_post_automation_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_scheduled_posts VALIDATE CONSTRAINT instagram_scheduled_posts_automation_check;
ALTER TABLE instagram_scheduled_posts VALIDATE CONSTRAINT instagram_scheduled_posts_automation_code_check;
ALTER TABLE instagram_scheduled_posts VALIDATE CONSTRAINT instagram_scheduled_posts_first_comment_check;
ALTER TABLE instagram_scheduled_posts VALIDATE CONSTRAINT instagram_scheduled_posts_first_comment_status_check;
ALTER TABLE instagram_scheduled_posts VALIDATE CONSTRAINT instagram_scheduled_posts_first_comment_result_check;
ALTER TABLE instagram_scheduled_posts VALIDATE CONSTRAINT instagram_scheduled_posts_automation_flow_fkey;

COMMIT;
