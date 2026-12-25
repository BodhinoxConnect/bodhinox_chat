-- ca1-a: a deleted agent leaves its lines and calls (agent_id becomes NULL) and takes its voice profile with it.
-- One existing table per file: one transaction must never hold locks on two parent tables.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270401210100_voice_agent_fkeys.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Parent first, as a delete or merge locks them: ALTER TABLE alone takes the child first and could deadlock with one.
LOCK TABLE ai_agents IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE voice_lines ADD CONSTRAINT voice_lines_agent_fkey FOREIGN KEY (account_id, agent_id)
  REFERENCES ai_agents(account_id, id) ON DELETE SET NULL (agent_id) NOT VALID; -- validated in 20270401210500
ALTER TABLE voice_agent_profiles ADD CONSTRAINT voice_agent_profiles_agent_fkey FOREIGN KEY (account_id, agent_id)
  REFERENCES ai_agents(account_id, id) ON DELETE CASCADE NOT VALID; -- validated in 20270401210500
ALTER TABLE voice_calls ADD CONSTRAINT voice_calls_agent_fkey FOREIGN KEY (account_id, agent_id)
  REFERENCES ai_agents(account_id, id) ON DELETE SET NULL (agent_id) NOT VALID; -- validated in 20270401210500
COMMIT;
