-- Backlog 189: the file a web form offers is one of its own workspace's stored files. Alone in its file: the key locks both tables for a
-- moment, media_objects first, as a deleted workspace and a save of the form reach them.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270425160100_web_form_after_submit_media_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE media_objects IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE web_forms IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE web_forms ADD CONSTRAINT web_forms_after_submit_media_fkey FOREIGN KEY (account_id, after_submit_media_id)
  REFERENCES media_objects(account_id, id) ON DELETE SET NULL (after_submit_media_id) NOT VALID; -- validated in 20270425160200
COMMIT;
