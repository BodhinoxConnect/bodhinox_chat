-- v3.1-d: a team limit goes with its template. Alone in its file: it briefly blocks writes to message_templates (locked first), and
-- one transaction must never hold locks on two of these tables. Validated in 20270321300400.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270321300200_template_team_limits_template_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE message_templates IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE template_team_limits ADD CONSTRAINT template_team_limits_template_fkey FOREIGN KEY (account_id, template_id)
  REFERENCES message_templates(account_id, id) ON DELETE CASCADE NOT VALID;
COMMIT;
