-- Instagram commenter identity. With Unified Login (Facebook Login for
-- Business) Meta names a commenter in the comments webhook (from.id) by an id
-- that differs from the IGSID their DMs use. The private reply's response
-- names the real IGSID (recipient_id); dm_igsid keeps it on the commenter's
-- comment events, so their later comments open their DM conversation and
-- never a second contact. NULL means unknown (the commenter id is used, as
-- before). Additive: a nullable column (no table rewrite) and a partial index.
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_comment_events ADD COLUMN dm_igsid text
  CONSTRAINT instagram_comment_events_dm_igsid_check CHECK (dm_igsid ~ '^\d{1,32}$');

-- The newest known IGSID of a commenter on one Instagram account.
CREATE INDEX instagram_comment_events_dm_idx ON instagram_comment_events (account_id, instagram_account_id, from_igsid, received_at DESC)
  WHERE dm_igsid IS NOT NULL; -- additive-exception: small table (comment events of connected accounts); the partial index starts empty, the build is bounded by the 5 s lock_timeout, and Prisma runs migrations in a transaction where CONCURRENTLY is not allowed
