-- A02 (232): a member's stars go when they leave the workspace. Alone in its file: it briefly blocks writes to
-- account_memberships (locked first). Validated in 20270412110600.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270412110400_template_member_state_member_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE account_memberships IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE template_member_state ADD CONSTRAINT template_member_state_member_fkey FOREIGN KEY (account_id, user_id)
  REFERENCES account_memberships(account_id, user_id) ON DELETE CASCADE NOT VALID;
COMMIT;
