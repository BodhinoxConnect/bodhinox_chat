-- v2.2-g: a calendar connection belongs to a member and goes, with its token, when the member leaves. Alone in its file: it
-- briefly blocks writes to account_memberships (locked first), and one transaction must never hold locks on two tables in use.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270318100100_calendar_connections_member_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE account_memberships IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE calendar_connections ADD CONSTRAINT calendar_connections_member_fkey FOREIGN KEY (account_id, user_id)
  REFERENCES account_memberships(account_id, user_id) ON DELETE CASCADE NOT VALID; -- validated in 20270318100200
COMMIT;
