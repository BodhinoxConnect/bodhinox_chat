-- A02 (214): a private saved reply goes when its owner leaves the workspace. A key between two tables in use has to lock both
-- (row writes only, for a moment; there is nothing to check yet). account_memberships comes first, the order in which removing
-- a member takes them; no request writes quick_replies and then account_memberships. Validated in 20270404100500.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270404100100_quick_replies_owner_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE account_memberships IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE quick_replies ADD CONSTRAINT quick_replies_owner_fkey FOREIGN KEY (account_id, owner_user_id)
  REFERENCES account_memberships(account_id, user_id) ON DELETE CASCADE NOT VALID;
COMMIT;
