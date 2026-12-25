-- v2.2-d: a ticket is assigned to a member of its workspace; removing the member unassigns it. Alone in its file: it briefly blocks writes to account_memberships
-- (locked first), and one transaction must never hold locks on two tables in use.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270315100400_tickets_assignee_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE account_memberships IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE tickets ADD CONSTRAINT tickets_assignee_fkey FOREIGN KEY (account_id, assigned_to)
  REFERENCES account_memberships(account_id, user_id) ON DELETE SET NULL (assigned_to) NOT VALID; -- validated in 20270315100600
COMMIT;
