-- Backlog 270: validates the keys of 20270428100010 and 20270428100020 (the table is new). VALIDATE lets row writes through.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270428100100_instagram_next_posts_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE instagram_next_post_bindings VALIDATE CONSTRAINT instagram_next_post_bindings_flow_fkey;
ALTER TABLE instagram_next_post_bindings VALIDATE CONSTRAINT instagram_next_post_bindings_account_fkey;
COMMIT;
