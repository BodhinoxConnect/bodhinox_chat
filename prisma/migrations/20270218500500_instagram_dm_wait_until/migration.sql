-- igp-b: the time a comment DM held back by the owner's hourly limit has reserved (private-reply.ts ownerLimitWait), so
-- each waiting DM gets its own slot instead of all of them trying again every 10 minutes. Written by the worker only.
-- The table already forces RLS. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_comment_events ADD COLUMN private_reply_wait_until timestamptz;

COMMIT;
