-- v1.5-d: an allowed message goes with its agent. Alone in its file: it briefly blocks writes to ai_agents (locked first), and one
-- transaction must never hold locks on two of these tables.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270225100020_ai_agent_assets_agent_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE ai_agents IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE ai_agent_assets ADD CONSTRAINT ai_agent_assets_agent_fkey FOREIGN KEY (account_id, agent_id)
  REFERENCES ai_agents(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270225100100
COMMIT;
