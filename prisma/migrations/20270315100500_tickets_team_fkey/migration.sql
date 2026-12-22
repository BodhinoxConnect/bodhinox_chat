-- v2.2-d: a ticket can belong to a team of its workspace; deleting the team clears it. Alone in its file: it briefly blocks writes to teams
-- (locked first), and one transaction must never hold locks on two tables in use.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270315100500_tickets_team_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE teams IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE tickets ADD CONSTRAINT tickets_team_fkey FOREIGN KEY (account_id, team_id)
  REFERENCES teams(account_id, id) ON DELETE SET NULL (team_id) NOT VALID; -- validated in 20270315100600
COMMIT;
