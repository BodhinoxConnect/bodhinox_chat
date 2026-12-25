-- v1.5-d: an allowed message goes with its saved message. Alone in its file: it briefly blocks writes to quick_replies (locked first), and one
-- transaction must never hold locks on two of these tables.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270225100030_ai_agent_assets_quick_reply_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE quick_replies IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE ai_agent_assets ADD CONSTRAINT ai_agent_assets_quick_reply_fkey FOREIGN KEY (account_id, quick_reply_id)
  REFERENCES quick_replies(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270225100100
COMMIT;
