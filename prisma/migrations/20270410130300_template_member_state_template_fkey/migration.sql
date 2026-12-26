-- A02 (232): a star goes with its template. Alone in its file: it briefly blocks writes to message_templates (locked first), and
-- one transaction must never hold locks on two tables in use. Validated in 20270410130600.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270410130300_template_member_state_template_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE message_templates IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE template_member_state ADD CONSTRAINT template_member_state_template_fkey FOREIGN KEY (account_id, template_id)
  REFERENCES message_templates(account_id, id) ON DELETE CASCADE NOT VALID;
COMMIT;
