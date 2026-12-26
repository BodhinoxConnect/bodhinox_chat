-- A01 feature 225: a deleted chat that got a new message meanwhile stays as the new chat, without the mutes and unread marks
-- members had set on the old one. The worker may change those two times, in its workspace only, and nothing else.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE POLICY worker_clear ON conversation_member_state FOR UPDATE TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id()); -- additive-exception: the table is new in this release (20270410110100) and small
GRANT UPDATE (muted_at, unread_marked_at) ON conversation_member_state TO bodhinox_worker;
COMMIT;
