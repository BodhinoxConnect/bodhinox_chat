-- Backlog 270: a post's automation is one of its own workspace. Deleting it empties only flow_id: the post stays given away.
-- Alone in its file: it locks flows, and the new table that nothing uses yet. Validated in 20270428100100.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270428100010_instagram_next_posts_flow_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE flows IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE instagram_next_post_bindings ADD CONSTRAINT instagram_next_post_bindings_flow_fkey FOREIGN KEY (account_id, flow_id)
  REFERENCES flows(account_id, id) ON DELETE SET NULL (flow_id) NOT VALID; -- validated in 20270428100100

COMMIT;
