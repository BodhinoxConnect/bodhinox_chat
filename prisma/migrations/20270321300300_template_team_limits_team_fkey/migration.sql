-- v3.1-d: a team limit goes with its team (a template whose last team is deleted is open to everyone again). Alone in its file: it
-- briefly blocks writes to teams (locked first). Validated in 20270321300400.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270321300300_template_team_limits_team_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE teams IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE template_team_limits ADD CONSTRAINT template_team_limits_team_fkey FOREIGN KEY (account_id, team_id)
  REFERENCES teams(account_id, id) ON DELETE CASCADE NOT VALID;
COMMIT;
