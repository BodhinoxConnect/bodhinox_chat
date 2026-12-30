-- Backlog 315: validates the key 20270411060100 added NOT VALID (a lighter lock, so reads and writes go on).
-- If this fails: prisma migrate resolve --rolled-back 20270411060300_presence_spans_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE member_presence_spans VALIDATE CONSTRAINT member_presence_spans_member_fkey;
COMMIT;
