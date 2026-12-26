-- S12: validates what 20270411190004 and 20270411190005 added NOT VALID (reads the tables, writes do not wait).
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270411190006_quick_reply_media_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE quick_replies VALIDATE CONSTRAINT quick_replies_kind_check;
ALTER TABLE quick_reply_media VALIDATE CONSTRAINT quick_reply_media_reply_fkey;
ALTER TABLE quick_reply_media VALIDATE CONSTRAINT quick_reply_media_file_fkey;
COMMIT;
