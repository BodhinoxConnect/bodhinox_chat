-- S12: quick_replies.kind gains 'media' (every earlier kind stays allowed), and a reply's file link goes with the reply.
-- One busy table in this file: quick_replies.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270411190004_quick_replies_kind_media, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE quick_replies DROP CONSTRAINT quick_replies_kind_check; -- additive-exception: replaced in the next statement by a superset check
ALTER TABLE quick_replies ADD CONSTRAINT quick_replies_kind_check
  CHECK (kind IN ('text', 'interactive', 'media')) NOT VALID; -- validated in 20270411190006
ALTER TABLE quick_reply_media ADD CONSTRAINT quick_reply_media_reply_fkey FOREIGN KEY (account_id, quick_reply_id)
  REFERENCES quick_replies(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270411190006
COMMIT;
