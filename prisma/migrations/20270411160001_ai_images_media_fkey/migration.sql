-- A picture is a stored file of the same workspace, and its row goes with it. Alone in its file: it briefly blocks writes to
-- media_objects (locked first), and one transaction must never hold locks on two tables in use.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270411160001_ai_images_media_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE media_objects IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE ai_images ADD CONSTRAINT ai_images_media_fkey FOREIGN KEY (account_id, media_id)
  REFERENCES media_objects(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270411160003
COMMIT;
