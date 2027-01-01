-- Backlog 254: a comment may also be answered in the chat that was already open ('open_chat'): its opening message was skipped.
-- The status stays when the flow and its runs are deleted, so nothing answers the comment a second time. Written only with IG_COMMENT_SELLING_ENABLED.
-- Every status from before stays. NOT VALID: no scan here, 20270428200100 validates it.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270428200000_instagram_comment_open_chat.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE instagram_comment_events DROP CONSTRAINT instagram_comment_events_private_reply_status_check; -- additive-exception: replaced at once below by a superset check (adds open_chat)
ALTER TABLE instagram_comment_events ADD CONSTRAINT instagram_comment_events_private_reply_status_check
  CHECK (private_reply_status IN ('none','queued','sent','unknown','expired','rejected','no_rule','open_chat')) NOT VALID;

COMMIT;
