-- Backlog 270: a post's Instagram account is one of its own workspace, and its rows go with it.
-- Alone in its file: it locks instagram_accounts, and the new table that nothing uses yet. Validated in 20270428100100.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270428100020_instagram_next_posts_account_fkey.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE instagram_accounts IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE instagram_next_post_bindings ADD CONSTRAINT instagram_next_post_bindings_account_fkey FOREIGN KEY (account_id, instagram_account_id)
  REFERENCES instagram_accounts(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270428100100

COMMIT;
