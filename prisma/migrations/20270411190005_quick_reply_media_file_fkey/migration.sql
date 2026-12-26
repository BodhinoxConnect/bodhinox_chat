-- S12: the file of a reply is always one of the same workspace (the key holds account_id). When the file is deleted only the
-- link goes: the reply keeps its name and caption until another file is chosen. Alone in its file: it briefly blocks
-- writes to media_objects.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270411190005_quick_reply_media_file_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE quick_reply_media ADD CONSTRAINT quick_reply_media_file_fkey FOREIGN KEY (account_id, media_id)
  REFERENCES media_objects(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270411190006
COMMIT;
