-- Backlog 71: who gets the replies to a campaign (behind CAMPAIGN_REPLY_ROUTING_ENABLED).
--
-- broadcasts.reply_assign_to: {"mode":"member","user_id":...} or {"mode":"team","team_id":...}, as on chat_links; NULL = as usual.
-- broadcasts.reply_mode: 'bots_first' (flows, rules and the AI answer first) or 'direct'; set together with reply_assign_to.
-- broadcasts.reply_last_user_id: the team's turn; only the worker moves it.
-- broadcasts.quiet_until_reply: the campaign message does not move the chat up in the list.
-- No keys to members or teams: one that is gone must not block a delete, and the code checks them when a chat is given.
--
-- Additive: nullable columns and a constant default (no rewrite). The checks are validated in 20270411030200. If it aborts
-- on lock_timeout: prisma migrate resolve --rolled-back 20270411030000_campaign_reply_routing.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts
  ADD COLUMN reply_assign_to jsonb,
  ADD COLUMN reply_mode text,
  ADD COLUMN reply_last_user_id uuid,
  ADD COLUMN quiet_until_reply boolean NOT NULL DEFAULT false;
-- IS TRUE: an object without a mode must fail, not pass as unknown.
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_reply_assign_to_check CHECK (reply_assign_to IS NULL OR (jsonb_typeof(reply_assign_to) = 'object' AND (
  (reply_assign_to->>'mode' = 'member' AND (reply_assign_to->>'user_id') IS NOT NULL) OR
  (reply_assign_to->>'mode' = 'team' AND (reply_assign_to->>'team_id') IS NOT NULL))) IS TRUE) NOT VALID;
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_reply_mode_check CHECK (
  (reply_mode IS NULL AND reply_assign_to IS NULL) OR
  ((reply_mode IN ('bots_first','direct')) IS TRUE AND reply_assign_to IS NOT NULL)) NOT VALID;

COMMIT;
