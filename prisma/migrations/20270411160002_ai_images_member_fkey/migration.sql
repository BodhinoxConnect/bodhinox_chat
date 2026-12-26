-- What a member asked for is theirs and goes when they leave the workspace; the picture stays in the media library. Alone in
-- its file: it briefly blocks writes to account_memberships (locked first).
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270411160002_ai_images_member_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE account_memberships IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE ai_images ADD CONSTRAINT ai_images_member_fkey FOREIGN KEY (account_id, user_id)
  REFERENCES account_memberships(account_id, user_id) ON DELETE CASCADE NOT VALID; -- validated in 20270411160003
COMMIT;
